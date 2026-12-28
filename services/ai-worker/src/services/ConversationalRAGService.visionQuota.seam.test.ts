/**
 * Seam test: a turn spends vision-fallback quota only when it has an image to
 * describe.
 *
 * Runs the real chain `buildConversationContext` →
 * `ConversationalRAGService.generateResponse` with an `apiKeyResolver` wired and
 * the real vision auth resolution. Faked at the external boundaries only: the
 * model client, redis, the image download, Prisma, the memory adapter, the
 * persona lookup, the key resolver and the system settings source.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { PersonaResolver } from '@tzurot/identity';
import { buildConversationContext } from '../jobs/handlers/pipeline/steps/conversationContextBuilder.js';
import type { PreparedContext } from '../jobs/handlers/pipeline/types.js';
import { ConversationalRAGService } from './ConversationalRAGService.js';
import type { ApiKeyResolver } from './ApiKeyResolver.js';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';

const mocks = vi.hoisted(() => ({
  modelInvoke: vi.fn(),
  quotaTryConsume: vi.fn(),
}));

// EXTERNAL BOUNDARY: the model client (main reply and vision describe alike).
vi.mock('@langchain/openai', () => ({
  ChatOpenAI: class MockChatOpenAI {
    invoke = mocks.modelInvoke;
    generate = async (messageSets: unknown[], options?: unknown) => {
      const message = await mocks.modelInvoke(messageSets[0], options);
      return { generations: [[{ message }]] };
    };
  },
}));

// EXTERNAL BOUNDARY: Redis.
vi.mock('../redis.js', () => ({
  checkModelVisionSupport: vi.fn().mockResolvedValue(true),
  zaiFreeTierFailureReactor: vi.fn().mockResolvedValue(undefined),
  visionFallbackQuota: {
    tryConsume: (...args: unknown[]) => mocks.quotaTryConsume(...args),
  },
  visionDescriptionCache: {
    get: vi.fn().mockResolvedValue(null),
    getCanonical: vi.fn().mockResolvedValue(null),
    store: vi.fn().mockResolvedValue(undefined),
    getFailure: vi.fn().mockResolvedValue(null),
    storeFailure: vi.fn().mockResolvedValue(undefined),
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
  },
  checkModelReasoningSupport: vi.fn().mockResolvedValue(false),
  checkModelContextLength: vi.fn().mockResolvedValue(null),
  rateLimitCache: {
    isRateLimited: vi.fn().mockResolvedValue({ rateLimited: false }),
    markRateLimited: vi.fn().mockResolvedValue(undefined),
  },
  creditExhaustionCache: {
    isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
    markCreditExhausted: vi.fn().mockResolvedValue(undefined),
  },
  keyInvalidCache: {
    isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
    markKeyInvalid: vi.fn().mockResolvedValue(undefined),
  },
}));

// EXTERNAL BOUNDARY: the image download.
vi.mock('../utils/imageToDataUrl.js', () => ({
  downloadImageToDataUrl: vi
    .fn()
    .mockResolvedValue({ dataUrl: 'data:image/png;base64,ZmFrZQ==', bytes: 4 }),
}));

vi.mock('./reference/BatchResolvers.js', () => ({
  batchResolveByDiscordIds: vi.fn().mockResolvedValue(new Map()),
}));

const PERSONALITY: LoadedPersonality = {
  id: 'personality-1',
  slug: 'test-bot',
  ownerId: 'owner-uuid',
  name: 'TestBot',
  displayName: 'Test Bot',
  systemPrompt: 'You are a test bot',
  characterInfo: 'Test character',
  personalityTraits: 'Helpful',
  model: 'glm-5.1',
  provider: AIProvider.ZaiCoding,
  visionModel: 'google/gemma-4-31b-it',
  temperature: 0.7,
  maxTokens: 500,
  contextWindowTokens: 131072,
  voiceEnabled: false,
};

const PERSONA_ID = '00000000-0000-4000-8000-000000000001';

const queryMemories = vi.fn();
const memoryAdapter = {
  queryMemories,
  queryMemoriesWithChannelScoping: queryMemories,
  stampRetrievedMemories: vi.fn(),
  getArchiveSummaryTrigger: vi.fn().mockReturnValue(undefined),
  getEmbeddingService: vi.fn().mockReturnValue(undefined),
} as unknown as PgvectorMemoryAdapter;

const personaResolver = {
  resolveForMemory: vi.fn(async () => ({ personaId: PERSONA_ID })),
  resolveToUuid: vi.fn(async (personaId: string) => personaId),
  getPersonaForPrompt: vi.fn().mockResolvedValue(null),
} as unknown as PersonaResolver;

/** A user with no OpenRouter key: an image lands on the metered system key. */
const apiKeyResolver = {
  tryResolveUserKey: vi.fn().mockResolvedValue(null),
  resolveApiKey: vi.fn().mockResolvedValue({
    apiKey: 'system-key',
    source: 'system',
    provider: AIProvider.OpenRouter,
    isGuestMode: false,
  }),
  resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
} as unknown as ApiKeyResolver;

const LINKED_IMAGE_HISTORY = [
  {
    id: 'hist-1',
    role: 'user',
    content: 'earlier',
    personaId: PERSONA_ID,
    messageMetadata: {
      referencedMessages: [
        {
          discordMessageId: 'linked-1',
          authorUsername: 'bob',
          authorDisplayName: 'Bob',
          content: 'linked',
          embeds: '',
          timestamp: '2026-01-01T00:00:00.000Z',
          locationContext: '',
          attachments: [
            {
              id: '123456789012345678',
              url: 'https://cdn.discordapp.com/attachments/1/2/cat.png',
              name: 'cat.png',
              contentType: CONTENT_TYPES.IMAGE_PNG,
              size: 1024,
            },
          ],
        },
      ],
    },
  },
];

async function runTurn(history: unknown[]) {
  const jobContext = {
    userId: 'user-1',
    userName: 'Tester',
    channelId: 'channel-1',
    serverId: 'server-1',
    activePersonaId: PERSONA_ID,
    activePersonaName: 'Tester',
  } as LLMGenerationJobData['context'];
  const prepared = {
    conversationHistory: [],
    // Enrichment writes onto these rows, so each turn gets its own copy.
    rawConversationHistory: structuredClone(history),
    participants: [],
  } as unknown as PreparedContext;

  const context = buildConversationContext(jobContext, prepared, undefined, 'req-1');
  const service = new ConversationalRAGService(
    {} as unknown as PrismaClient,
    memoryAdapter,
    personaResolver,
    apiKeyResolver
  );
  return service.generateResponse(PERSONALITY, 'hello there', context, {
    userApiKey: 'user-zai-key',
    effectiveProvider: AIProvider.ZaiCoding,
    keyProvenance: 'user',
    effectiveTier: 'paid',
    providerRoutingOptOut: false,
    skipMemoryStorage: true,
  });
}

describe('vision fallback quota through the real generation chain', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.clearAllMocks();
    registerSystemSettings({
      get: (key: keyof typeof SYSTEM_SETTINGS_FALLBACKS) =>
        key === 'factsInPromptEnabled' ? false : SYSTEM_SETTINGS_FALLBACKS[key],
    } as unknown as SystemSettingsService);
    mocks.modelInvoke.mockResolvedValue(new AIMessage('a reply'));
    mocks.quotaTryConsume.mockResolvedValue(true);
    queryMemories.mockResolvedValue([]);
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
    vi.useRealTimers();
  });

  it('charges no quota on a turn with no image', async () => {
    await runTurn([]);

    expect(mocks.quotaTryConsume).not.toHaveBeenCalled();
  });

  it('charges once for a turn with one linked history image', async () => {
    await runTurn(LINKED_IMAGE_HISTORY);

    expect(mocks.quotaTryConsume.mock.calls).toEqual([['user-1']]);
  });
});
