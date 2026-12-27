/**
 * Real-chain test for forwarded turns across `@tzurot/common-types` and `@tzurot/ai-worker`.
 *
 * Exercises `rawAssemblyInputsSchema.parse` -> `buildConversationContext` ->
 * `MemoryPersistenceService` (immediate and deferred paths) ->
 * `LongTermMemoryService.storeInteraction` -> `episodeTextForExtraction` and
 * `splitMemoryContent` -> `formatMemoriesContextWithStats` with zero mocked
 * intermediate transforms. Only external boundaries (Prisma, vector store
 * write, and persona lookup) are stubbed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { splitMemoryContent } from '@tzurot/common-types/utils/memoryContentSplit';
import { buildConversationContext } from '../jobs/handlers/pipeline/steps/conversationContextBuilder.js';
import type { PreparedContext } from '../jobs/handlers/pipeline/types.js';
import { LongTermMemoryService } from './LongTermMemoryService.js';
import { MemoryPersistenceService } from './MemoryPersistenceService.js';
import type { MemoryRetriever } from './MemoryRetriever.js';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { episodeTextForExtraction } from './extraction/episodeTextForExtraction.js';
import {
  formatMemoriesContextWithStats,
  MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE,
} from './prompt/MemoryFormatter.js';

const FORWARDED_TEXT = 'Book club moved to Maple Street Library at 2pm';
const ASSISTANT_REPLY = 'Noted!';
const REFERENCED_TEXT = 'Prior deleted reply';

describe('forwarded memory real chain', () => {
  let capturedTexts: string[];
  let mockPrisma: PrismaClient;
  let mockMemoryManager: PgvectorMemoryAdapter;
  let mockMemoryRetriever: MemoryRetriever;
  let persistence: MemoryPersistenceService;

  const personality: LoadedPersonality = {
    id: 'personality-nova',
    name: 'Nova',
    displayName: 'Nova',
    slug: 'nova',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'You are Nova',
    model: 'test-model',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 2000,
    contextWindowTokens: 131072,
    characterInfo: 'Test character',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  const preparedContext: PreparedContext = {
    conversationHistory: [],
    rawConversationHistory: [],
    participants: [],
  };

  const buildJobContext = (rawIsForwarded?: boolean): LLMGenerationJobData['context'] => ({
    kind: 'envelope',
    userId: 'user-alice',
    userName: 'Alice',
    channelId: 'channel-1',
    serverId: 'server-1',
    turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
    activePersonaId: 'persona-alice',
    activePersonaName: 'Alice',
    rawAssemblyInputs: rawAssemblyInputsSchema.parse({
      rawMessageContent: FORWARDED_TEXT,
      ...(rawIsForwarded !== undefined ? { rawIsForwarded } : {}),
    }),
  });

  const assertForwardedOutputs = (captured: string) => {
    expect(episodeTextForExtraction(captured)).toBe(
      `{user}: <shared_text kind="forward">${FORWARDED_TEXT}</shared_text>\n{assistant}: ${ASSISTANT_REPLY}`
    );

    const split = splitMemoryContent(captured);
    expect(split).not.toBeNull();
    const render = formatMemoriesContextWithStats(
      [
        {
          pageContent: captured,
          metadata: {
            id: 'mem-1',
            userTurn: split!.user,
            subjectName: 'Alice',
            personalityName: 'Nova',
            archiveRender: { mode: 'split', linkedFacts: [] },
          },
        },
      ],
      undefined,
      { subjectName: 'Alice', personalityName: 'Nova', personalityId: personality.id }
    );
    expect(render.text).toContain(`<shared_text kind="forward">${FORWARDED_TEXT}</shared_text>`);
    expect(render.text).toContain(MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE);
    expect(render.summary.sharedTextBlocks).toBe(1);
  };

  beforeEach(() => {
    capturedTexts = [];
    mockPrisma = {
      pendingMemory: {
        create: vi.fn().mockResolvedValue({ id: 'pending-1' }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;

    mockMemoryManager = {
      addMemory: vi.fn().mockImplementation(async (data: { text: string }) => {
        capturedTexts.push(data.text);
        return ['mem-1'];
      }),
    } as unknown as PgvectorMemoryAdapter;

    mockMemoryRetriever = {
      resolvePersonaForMemory: vi.fn().mockResolvedValue({ personaId: 'persona-alice' }),
    } as unknown as MemoryRetriever;

    const longTermMemory = new LongTermMemoryService(mockPrisma, mockMemoryManager);
    persistence = new MemoryPersistenceService(longTermMemory, mockMemoryRetriever);
  });

  it('threads rawIsForwarded=true through immediate storage, extraction, and split recall', async () => {
    const context = buildConversationContext(
      buildJobContext(true),
      preparedContext,
      undefined,
      'req-chain-1'
    );

    await persistence.storeInteraction({
      personality,
      context,
      contentForStorage: FORWARDED_TEXT,
      responseContent: ASSISTANT_REPLY,
      referencedMessagesTextForSearch: undefined,
    });

    expect(capturedTexts).toHaveLength(1);
    const captured = capturedTexts[0]!;
    expect(captured).toBe(
      `{user}: [Forwarded content: ${FORWARDED_TEXT}]\n{assistant}: ${ASSISTANT_REPLY}`
    );
    assertForwardedOutputs(captured);
  });

  it('strips trailing referenced content on a forwarded immediate turn while keeping the forward fenced', async () => {
    const context = buildConversationContext(
      buildJobContext(true),
      preparedContext,
      undefined,
      'req-chain-2'
    );

    await persistence.storeInteraction({
      personality,
      context,
      contentForStorage: FORWARDED_TEXT,
      responseContent: ASSISTANT_REPLY,
      referencedMessagesTextForSearch: REFERENCED_TEXT,
    });

    expect(capturedTexts).toHaveLength(1);
    const captured = capturedTexts[0]!;
    expect(captured).toBe(
      `{user}: [Forwarded content: ${FORWARDED_TEXT}]\n\n[Referenced content: ${REFERENCED_TEXT}]\n{assistant}: ${ASSISTANT_REPLY}`
    );
    assertForwardedOutputs(captured);
  });

  it('threads rawIsForwarded=true through deferred memory build and storage', async () => {
    const context = buildConversationContext(
      buildJobContext(true),
      preparedContext,
      undefined,
      'req-chain-3'
    );

    const deferred = await persistence.buildDeferredMemoryData({
      context,
      personalityId: personality.id,
      contentForStorage: FORWARDED_TEXT,
      responseContent: ASSISTANT_REPLY,
      referencedMessagesTextForSearch: REFERENCED_TEXT,
    });
    expect(deferred).not.toBeNull();
    await persistence.storeDeferredMemory(personality, context, deferred!);

    expect(capturedTexts).toHaveLength(1);
    const captured = capturedTexts[0]!;
    expect(captured).toBe(
      `{user}: [Forwarded content: ${FORWARDED_TEXT}]\n\n[Referenced content: ${REFERENCED_TEXT}]\n{assistant}: ${ASSISTANT_REPLY}`
    );
    assertForwardedOutputs(captured);
  });

  it('keeps non-forwarded turns unwrapped across storage, extraction, and split recall', async () => {
    for (const flag of [false, undefined] as const) {
      capturedTexts = [];
      const context = buildConversationContext(
        buildJobContext(flag),
        preparedContext,
        undefined,
        'req-chain-plain'
      );

      await persistence.storeInteraction({
        personality,
        context,
        contentForStorage: FORWARDED_TEXT,
        responseContent: ASSISTANT_REPLY,
        referencedMessagesTextForSearch: undefined,
      });

      expect(capturedTexts).toHaveLength(1);
      const captured = capturedTexts[0]!;
      expect(captured).not.toContain('[Forwarded content:');
      expect(captured).toBe(`{user}: ${FORWARDED_TEXT}\n{assistant}: ${ASSISTANT_REPLY}`);

      const extracted = episodeTextForExtraction(captured);
      expect(extracted).toBe(captured);
      expect(extracted).not.toContain('<shared_text');

      const split = splitMemoryContent(captured);
      expect(split).not.toBeNull();
      const render = formatMemoriesContextWithStats(
        [
          {
            pageContent: captured,
            metadata: {
              id: 'mem-plain',
              userTurn: split!.user,
              subjectName: 'Alice',
              personalityName: 'Nova',
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ],
        undefined,
        { subjectName: 'Alice', personalityName: 'Nova', personalityId: personality.id }
      );
      expect(render.text).not.toContain('<shared_text');
      expect(render.text).not.toContain(MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE);
      expect(render.summary.sharedTextBlocks).toBe(0);
    }
  });
});
