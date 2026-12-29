/**
 * Component Test: Deleted-Account In-Flight Storage Chain (PGlite)
 *
 * Exercises the real post-generation storage chain over PGlite PostgreSQL:
 *   GenerationStep -> MemoryPersistenceService -> LongTermMemoryService ->
 *   PgvectorMemoryAdapter (with fake IEmbeddingService) ->
 *   persistSuccessDiagnostic -> storeDiagnosticLog ->
 *   PendingMemoryProcessor
 *
 * Only the LLM response and the embedding vector generator are faked.
 * Proves that when an account is deleted between generation and storage:
 * - No memory, pending-memory, or diagnostic-log row is written
 * - Re-signing up with the same deterministic user/persona IDs resurrects nothing
 * - A live account through the exact same chain still stores memory and diagnostic rows
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { JobType } from '@tzurot/common-types/constants/queue';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  generatePersonalityUuid,
  generatePersonaUuid,
  generateUserUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import type { IEmbeddingService } from '@tzurot/embeddings';
import { PersonaResolver } from '@tzurot/identity';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { GenerationStep } from '../jobs/handlers/pipeline/steps/GenerationStep.js';
import { persistSuccessDiagnostic } from '../jobs/handlers/pipeline/steps/successDiagnostic.js';
import type { GenerationContext, ResolvedAuth } from '../jobs/handlers/pipeline/types.js';
import { PendingMemoryProcessor } from '../jobs/PendingMemoryProcessor.js';
import type { ConversationalRAGService } from './ConversationalRAGService.js';
import type { ConversationContext, RAGResponse } from './ConversationalRAGTypes.js';
import { LongTermMemoryService } from './LongTermMemoryService.js';
import { MemoryPersistenceService } from './MemoryPersistenceService.js';
import { MemoryRetriever } from './MemoryRetriever.js';
import { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

function createFakeEmbeddingService(): IEmbeddingService {
  return {
    initialize: async () => true,
    getEmbedding: async () => {
      const vec = new Float32Array(384);
      vec[0] = 1;
      return vec;
    },
    getDimensions: () => 384,
    isServiceReady: () => true,
    shutdown: async () => undefined,
  };
}

describe('deleted-account in-flight storage chain (PGlite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  const ownerDiscordId = '900000000000000001';
  const ownerUsername = 'owner_account';
  const ownerUserId = generateUserUuid(ownerDiscordId);
  const ownerPersonaId = generatePersonaUuid(ownerUsername, ownerUserId);

  const userDiscordId = '900000000000000002';
  const userUsername = 'departing_user';
  const userId = generateUserUuid(userDiscordId);
  const personaId = generatePersonaUuid(userUsername, userId);

  const personalitySlug = 'shared-character-chain';
  const personalityId = generatePersonalityUuid(personalitySlug);
  const channelId = '800000000000000001';
  const serverId = '700000000000000001';

  const sharedPersonality: LoadedPersonality = {
    id: personalityId,
    name: 'SharedCharacter',
    displayName: 'Shared Character',
    slug: personalitySlug,
    ownerId: ownerUserId,
    systemPrompt: 'You are a shared character.',
    model: 'anthropic/claude-sonnet-4',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 2000,
    contextWindowTokens: 8192,
    characterInfo: 'A shared test character',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  async function seedDepartingUser(): Promise<void> {
    await seedUserWithPersona(prisma, {
      userId,
      personaId,
      discordId: userDiscordId,
      username: userUsername,
      personaName: 'DepartingUser',
      personaContent: 'User persona',
    });
  }

  function createJob(requestId: string): Job<LLMGenerationJobData> {
    return {
      id: `job-${requestId}`,
      data: {
        requestId,
        jobType: JobType.LLMGeneration,
        personality: sharedPersonality,
        message: 'Hello from an in-flight turn',
        context: {
          kind: 'envelope',
          userId: userDiscordId,
          userInternalId: userId,
          userName: userUsername,
          channelId,
          serverId,
          activePersonaId: personaId,
          activePersonaName: 'DepartingUser',
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        },
        responseDestination: {
          type: 'discord',
          channelId,
        },
      },
    } as Job<LLMGenerationJobData>;
  }

  function buildAuth(): ResolvedAuth {
    return {
      apiKey: 'fake-test-api-key',
      provider: AIProvider.OpenRouter,
      isGuestMode: false,
      providerRoutingOptOut: false,
      keyProvenance: 'user',
      effectiveTier: 'paid',
      audioProviderKeys: new Map(),
    };
  }

  function buildRealChain(onAfterDeferredBuilt?: () => Promise<void>): {
    generationStep: GenerationStep;
    processor: PendingMemoryProcessor;
  } {
    const adapter = new PgvectorMemoryAdapter(prisma, createFakeEmbeddingService());
    const personaResolver = new PersonaResolver(prisma);
    const memoryRetriever = new MemoryRetriever(prisma, adapter, personaResolver);
    const longTermMemory = new LongTermMemoryService(prisma, adapter);
    const memoryPersistence = new MemoryPersistenceService(longTermMemory, memoryRetriever);

    const ragService = {
      generateResponse: async (
        personality: LoadedPersonality,
        _message: unknown,
        context: ConversationContext
      ): Promise<RAGResponse> => {
        const reply = 'Hello back from the shared character!';
        const deferredMemoryData =
          (await memoryPersistence.buildDeferredMemoryData({
            context,
            personalityId: personality.id,
            contentForStorage: 'Hello from an in-flight turn',
            responseContent: reply,
            referencedMessagesTextForStorage: undefined,
          })) ?? undefined;

        expect(deferredMemoryData?.personaId).toBe(personaId);

        if (onAfterDeferredBuilt !== undefined) {
          await onAfterDeferredBuilt();
        }

        return {
          content: reply,
          retrievedMemories: 0,
          tokensIn: 20,
          tokensOut: 12,
          modelUsed: personality.model ?? 'anthropic/claude-sonnet-4',
          deferredMemoryData,
        };
      },
      storeDeferredMemory: (
        personality: LoadedPersonality,
        context: ConversationContext,
        deferredData: NonNullable<RAGResponse['deferredMemoryData']>
      ) => memoryPersistence.storeDeferredMemory(personality, context, deferredData),
    } as unknown as ConversationalRAGService;

    return {
      generationStep: new GenerationStep(ragService, prisma),
      processor: new PendingMemoryProcessor(prisma, adapter),
    };
  }

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
  }, 30000);

  beforeEach(async () => {
    await prisma.llmDiagnosticLog.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
    await prisma.conversationHistory.deleteMany();
    await prisma.personality.deleteMany();
    await prisma.user.deleteMany();

    await seedUserWithPersona(prisma, {
      userId: ownerUserId,
      personaId: ownerPersonaId,
      discordId: ownerDiscordId,
      username: ownerUsername,
      personaName: 'OwnerPersona',
      personaContent: 'Owner persona',
    });

    await prisma.personality.create({
      data: {
        id: personalityId,
        name: sharedPersonality.name,
        slug: personalitySlug,
        ownerId: ownerUserId,
        characterInfo: sharedPersonality.characterInfo ?? 'A shared test character',
        personalityTraits: sharedPersonality.personalityTraits ?? 'Helpful',
      },
    });

    await seedDepartingUser();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('writes no memory, pending, or diagnostic row when account is deleted mid-flight and resurrects nothing on re-signup', async () => {
    const { generationStep, processor } = buildRealChain(async () => {
      // Account deleted between generation (deferred memory built) and storage.
      await prisma.user.delete({ where: { id: userId } });
    });

    const initial: GenerationContext = {
      job: createJob('req-deleted-midflight'),
      startTime: Date.now(),
      config: { effectivePersonality: sharedPersonality, configSource: 'personality' },
      auth: buildAuth(),
      preparedContext: {
        rawConversationHistory: [],
        participants: [],
      },
    };

    const out = await generationStep.process(initial);
    expect(out.result?.success).toBe(true);

    // Observe the fire-and-forget diagnostic user lookup settling so the 0-row
    // assertion below cannot pass vacuously before persistDiagnosticRow runs.
    const originalFindUnique = prisma.user.findUnique.bind(prisma.user);
    const diagnosticLookups: Promise<unknown>[] = [];
    const findUniqueSpy = vi
      .spyOn(prisma.user, 'findUnique')
      .mockImplementation((args: Parameters<typeof prisma.user.findUnique>[0]) => {
        const result = originalFindUnique(args);
        if (args.where.discordId !== undefined) {
          diagnosticLookups.push(result);
        }
        return result;
      });

    try {
      persistSuccessDiagnostic(prisma, out);

      await vi.waitFor(() => expect(diagnosticLookups).toHaveLength(1));
      await Promise.allSettled(diagnosticLookups);
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally {
      findUniqueSpy.mockRestore();
    }

    expect(await prisma.memory.count()).toBe(0);
    expect(await prisma.pendingMemory.count()).toBe(0);
    expect(await prisma.llmDiagnosticLog.count()).toBe(0);

    // Re-signup with the exact same deterministic discordId, userId, and personaId:
    // nothing was left in pending_memories, so a retry sweep writes nothing.
    await seedDepartingUser();
    const retryStats = await processor.processPendingMemories();
    expect(retryStats).toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 0 });
    expect(await prisma.memory.count()).toBe(0);
    expect(await prisma.pendingMemory.count()).toBe(0);
  });

  it('control: writes memory and diagnostic rows for a live account through the exact same chain', async () => {
    const { generationStep } = buildRealChain();

    const initial: GenerationContext = {
      job: createJob('req-live-account'),
      startTime: Date.now(),
      config: { effectivePersonality: sharedPersonality, configSource: 'personality' },
      auth: buildAuth(),
      preparedContext: {
        rawConversationHistory: [],
        participants: [],
      },
    };

    const out = await generationStep.process(initial);
    expect(out.result?.success).toBe(true);

    persistSuccessDiagnostic(prisma, out);

    expect(await prisma.memory.count()).toBe(1);
    expect(await prisma.pendingMemory.count()).toBe(0);
    await vi.waitFor(async () => {
      expect(await prisma.llmDiagnosticLog.count()).toBe(1);
    });
  });
});
