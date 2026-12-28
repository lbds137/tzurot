/**
 * Tests for ConversationalRAGService
 *
 * Unit tests for the RAG orchestration service that coordinates:
 * - LLMInvoker: Model management and invocation
 * - MemoryRetriever: LTM queries and persona lookups
 * - PromptBuilder: System prompt construction
 * - LongTermMemoryService: pgvector storage
 * - MultimodalProcessor: Attachment processing (vision/transcription)
 * - ReferencedMessageFormatter: Reference formatting
 * - ContextWindowManager: Token budgeting
 */

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { ConversationalRAGService } from './ConversationalRAGService.js';
import type { MemoryPersistenceService } from './MemoryPersistenceService.js';
import { promptHash } from './cacheObservability.js';
import type { MemoryDocument } from './ConversationalRAGTypes.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import type { ProcessedAttachment } from './MultimodalProcessor.js';
import type { ApiKeyResolver } from './ApiKeyResolver.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { CONTENT_TYPES, AttachmentType } from '@tzurot/common-types/constants/media';

// Mock the cross-provider vision resolver so we can assert resolveVisionAuth wiring
// without exercising the real key-resolution path.
const { mockResolveVisionConfig } = vi.hoisted(() => ({
  mockResolveVisionConfig: vi.fn(),
}));

// The realMessagesEnabled rollout flag (PR 2.3). Hoisted so the mock factory
// (which runs at import time) can close over a mutable flag — a plain `let`
// initializes AFTER the factory would already need it. Defaults false so
// every existing test in this file sees today's byte-identical shape; the
// "real messages (PR 2.3)" describe block below flips it per test.
const { settingsState, getSystemSettingSpy } = vi.hoisted(() => {
  const settingsState = { realMessagesEnabled: false, headerSpoofNeutralizeEnabled: false };
  // vi.fn wrapper (not a plain function) so the single-capture invariant test
  // below can count reads of the realMessagesEnabled/headerSpoofNeutralizeEnabled
  // keys per turn.
  const getSystemSettingSpy = vi.fn((key: string) => {
    if (key === 'realMessagesEnabled') {
      return settingsState.realMessagesEnabled;
    }
    if (key === 'headerSpoofNeutralizeEnabled') {
      return settingsState.headerSpoofNeutralizeEnabled;
    }
    return false;
  });
  return { settingsState, getSystemSettingSpy };
});
vi.mock('@tzurot/common-types/services/SystemSettingsService', () => ({
  getSystemSetting: getSystemSettingSpy,
}));

// One shared logger spy for every createLogger() consumer in this module graph,
// so the 'Generated response' log object can be asserted directly.
const { mockLogger } = vi.hoisted(() => {
  const logger: Record<string, unknown> = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
  };
  logger.child = vi.fn(() => logger);
  return { mockLogger: logger };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

// Set up mocks using async factories (vi.mock is hoisted before imports)
vi.mock('./LLMInvoker.js', async () => {
  const { mockLLMInvoker } = await import('../test/mocks/LLMInvoker.mock.js');
  return mockLLMInvoker;
});
vi.mock('./MemoryRetriever.js', async () => {
  const { mockMemoryRetriever } = await import('../test/mocks/MemoryRetriever.mock.js');
  return mockMemoryRetriever;
});
vi.mock('./PromptBuilder.js', async () => {
  const { mockPromptBuilder } = await import('../test/mocks/PromptBuilder.mock.js');
  return mockPromptBuilder;
});
vi.mock('./context/ContextWindowManager.js', async () => {
  const { mockContextWindowManager } = await import('../test/mocks/ContextWindowManager.mock.js');
  return mockContextWindowManager;
});
vi.mock('./LongTermMemoryService.js', async () => {
  const { mockLongTermMemoryService } = await import('../test/mocks/LongTermMemoryService.mock.js');
  return mockLongTermMemoryService;
});
vi.mock('./ReferencedMessageFormatter.js', async () => {
  const { mockReferencedMessageFormatter } =
    await import('../test/mocks/ReferencedMessageFormatter.mock.js');
  return mockReferencedMessageFormatter;
});
vi.mock('./MultimodalProcessor.js', async () => {
  const { mockMultimodalProcessor } = await import('../test/mocks/utils.mock.js');
  return mockMultimodalProcessor;
});
vi.mock('../utils/responseCleanup.js', async () => {
  const { mockResponseCleanup } = await import('../test/mocks/utils.mock.js');
  return mockResponseCleanup;
});
vi.mock('../utils/promptPlaceholders.js', async () => {
  const { mockPromptPlaceholders } = await import('../test/mocks/utils.mock.js');
  return mockPromptPlaceholders;
});
vi.mock('../utils/errorHandling.js', async () => {
  const { mockErrorHandling } = await import('../test/mocks/utils.mock.js');
  return mockErrorHandling;
});
vi.mock('./UserReferenceResolver.js', async () => {
  const { mockUserReferenceResolver } = await import('../test/mocks/UserReferenceResolver.mock.js');
  return mockUserReferenceResolver;
});
vi.mock('../redis.js', () => ({
  visionDescriptionCache: {
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    getCanonical: vi.fn().mockResolvedValue(null),
  },
  checkModelReasoningSupport: vi.fn().mockResolvedValue(true),
  checkModelContextLength: vi.fn().mockResolvedValue(null),
  creditExhaustionCache: {
    markCreditExhausted: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('./storedReferenceHydrator.js', () => ({
  hydrateStoredReferences: vi.fn().mockResolvedValue(undefined),
}));
// The durable-reference write. Mocked so the SEAM is assertable — what this
// service forwards is the hop where a built reference would silently stop being
// persisted, and no output of generateResponse would change if it did.
const mockPersistBuiltReferences = vi.fn().mockResolvedValue(undefined);
vi.mock('./context/referencePersistence.js', () => ({
  persistBuiltReferences: (...args: unknown[]) => mockPersistBuiltReferences(...args),
}));
vi.mock('./multimodal/visionAuthResolver.js', () => ({
  resolveVisionConfig: mockResolveVisionConfig,
}));
// Fact-retrieval gate mocked so the wiring (personaId in, facts out) is
// assertable without the flag/embedding/DB path. Default: no facts (existing
// tests see facts: []).
vi.mock('./factRetrievalHelper.js', () => {
  const retrieveFactsForPrompt = vi.fn().mockResolvedValue([]);
  return {
    retrieveFactsForPrompt,
    createFactRetriever: vi.fn().mockReturnValue(undefined),
    // Delegating mock: preserves this suite's two seam assertions (the
    // MemoryRetriever call args and the fact-gate call args) across the
    // Step-3 extraction. The REAL retrieveMemoriesAndFacts wiring is
    // covered directly in factRetrievalHelper.test.ts.
    retrieveMemoriesAndFacts: vi.fn(
      async (opts: {
        memoryRetriever: {
          retrieveRelevantMemories: (
            p: unknown,
            q: string,
            c: unknown,
            o: unknown
          ) => Promise<{ memories: unknown[]; freshModeEnabled: boolean; personaId?: string }>;
        };
        factRetriever: unknown;
        personality: { id: string };
        searchQuery: string;
        context: unknown;
        configOverrides?: { shareLtmAcrossPersonalities?: boolean };
      }) => {
        const retrieval = await opts.memoryRetriever.retrieveRelevantMemories(
          opts.personality,
          opts.searchQuery,
          opts.context,
          opts.configOverrides
        );
        const facts = await retrieveFactsForPrompt(
          opts.factRetriever,
          opts.personality.id,
          retrieval.personaId,
          opts.searchQuery,
          opts.configOverrides?.shareLtmAcrossPersonalities ?? false
        );
        return { ...retrieval, facts };
      }
    ),
  };
});

// Import mock accessors and fixtures (after vi.mock declarations)
import {
  getLLMInvokerMock,
  getMemoryRetrieverMock,
  getPromptBuilderMock,
  getContextWindowManagerMock,
  getLongTermMemoryServiceMock,
  getReferencedMessageFormatterMock,
  getUserReferenceResolverMock,
  mockProcessAttachments,
  mockReplacePromptPlaceholders,
  createMockPersonality,
  createMockContext,
  resetAllMocks,
} from '../test/mocks/index.js';
import { checkModelContextLength } from '../redis.js';
import { retrieveFactsForPrompt } from './factRetrievalHelper.js';
import { enrichmentKey } from './prompt/QuoteFormatter.js';

// Prisma is injected into the constructor, but every DB-touching child
// (MemoryRetriever, LongTermMemoryService, UserReferenceResolver) is mocked
// above — so this placeholder is stored and never dereferenced.
const mockPrisma = {} as unknown as PrismaClient;

describe('ConversationalRAGService', () => {
  let service: ConversationalRAGService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Restore default mock implementations after mockReset clears them
    resetAllMocks();
    // clearAllMocks resets call history but NOT implementations — restore the
    // no-facts default so a test that opts into facts can't leak into the next.
    vi.mocked(retrieveFactsForPrompt).mockResolvedValue([]);
    // Create service - this populates the mock instances via constructors
    service = new ConversationalRAGService(mockPrisma);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('cross-provider vision auth', () => {
    it('resolves vision config once with the effective main provider + key when an apiKeyResolver is wired', async () => {
      mockResolveVisionConfig.mockResolvedValue({
        kind: 'resolved',
        config: {
          apiKey: 'vision-provider-key',
          provider: AIProvider.OpenRouter,
          model: 'google/gemma-4-31b-it',
          source: 'user',
          isGuestMode: false,
        },
      });
      const serviceWithResolver = new ConversationalRAGService(
        mockPrisma,
        undefined,
        undefined,
        {} as unknown as ApiKeyResolver
      );
      const personality = createMockPersonality();
      // Non-undefined so the `context.requestId` → vision-auth-bundle hop is
      // observable here: it is the idempotency anchor the guest piggyback vision
      // tier meters admission by, and this is the only test that runs the real
      // `resolveRagVisionAuth` between the service and the mocked resolver.
      const context = createMockContext({ requestId: 'req-sentinel-rag-service' });

      await serviceWithResolver.generateResponse(personality, 'Hi', context, {
        userApiKey: 'main-model-key', // z.ai main key — must NOT leak to the OpenRouter vision call
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        effectiveProvider: AIProvider.ZaiCoding,
      });

      expect(mockResolveVisionConfig).toHaveBeenCalledTimes(1);
      expect(mockResolveVisionConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'main-model-key',
          userId: context.userId,
          requestId: 'req-sentinel-rag-service',
        })
      );
    });

    it('does not resolve vision config when no apiKeyResolver is wired (legacy/degrade path)', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      // `service` (from beforeEach) is constructed without an apiKeyResolver.
      await service.generateResponse(personality, 'Hi', context, {
        userApiKey: 'main-model-key',
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        effectiveProvider: AIProvider.ZaiCoding,
      });

      expect(mockResolveVisionConfig).not.toHaveBeenCalled();
    });
  });

  describe('RAG service orchestration', () => {
    it('should orchestrate the full RAG flow and return response', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result).toMatchObject({
        content: 'AI response',
        retrievedMemories: 0,
        modelUsed: 'test-model',
      });
    });

    it('writes the built references down, scoped to this turn', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      getReferencedMessageFormatterMock().formatReferencedMessages.mockResolvedValueOnce({
        formatted: '<contextual_references/>',
        searchText: '',
        storageText: '',
        durable: [{ discordMessageId: 'ref-9', content: 'SENTINEL_PERSISTED_REFERENCE' }],
      });

      await service.generateResponse(
        personality,
        'Hello',
        {
          ...context,
          referencedMessages: [
            {
              referenceNumber: 1,
              discordMessageId: 'ref-9',
              discordUserId: 'user-9',
              authorUsername: 'quoted',
              authorDisplayName: 'Quoted',
              content: 'the quoted text',
              embeds: '',
              timestamp: '2026-07-31T12:00:00.000Z',
              locationContext: '',
            },
          ],
        },
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      expect(mockPersistBuiltReferences).toHaveBeenCalledWith(
        expect.objectContaining({
          references: [{ discordMessageId: 'ref-9', content: 'SENTINEL_PERSISTED_REFERENCE' }],
          personalityId: personality.id,
          scope: expect.objectContaining({ channelId: context.channelId, serverId: 'server-789' }),
        })
      );
    });

    it('enriches history BEFORE rendering references, so a deduped stub can subtract', async () => {
      // The step ORDER, asserted at the hop that depends on it. The subtraction
      // set is derived from `imageDescriptions` on the history entry, and the
      // only thing that populates that field is history enrichment — so a
      // populated set crossing into the formatter is proof enrichment already
      // ran. Reversing the two steps leaves the set empty and the same paid
      // description prints in <contextual_references> AND <chat_log>.
      const VISION_SENTINEL = 'SENTINEL_ORDER_VISION_3f9a: a tabby asleep on a keyboard';
      const imageUrl = 'https://cdn.discordapp.com/attachments/1/2/cat.png';
      const personality = createMockPersonality();
      const context = createMockContext({
        rawConversationHistory: [
          {
            id: 'db-row-uuid-1',
            discordMessageId: ['ref-9'],
            role: 'user',
            content: 'look at my cat',
          },
        ],
        preprocessedExtendedContextAttachments: [
          {
            type: AttachmentType.Image,
            description: VISION_SENTINEL,
            originalUrl: imageUrl,
            metadata: {
              url: imageUrl,
              name: 'cat.png',
              contentType: CONTENT_TYPES.IMAGE_PNG,
              size: 1000,
              sourceDiscordMessageId: 'ref-9',
            },
          },
        ],
        referencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: 'ref-9',
            discordUserId: 'user-9',
            authorUsername: 'quoted',
            authorDisplayName: 'Quoted',
            content: 'look at my cat',
            embeds: '',
            timestamp: '2026-07-31T12:00:00.000Z',
            locationContext: '',
            isDeduplicated: true,
          },
        ],
      });

      await service.generateResponse(personality, 'what breed is that', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const batchInputs = getReferencedMessageFormatterMock().formatReferencedMessages.mock
        .calls[0]?.[4] as { carriedByChatLog?: Map<string, ReadonlySet<string>> } | undefined;
      expect(batchInputs?.carriedByChatLog?.get('ref-9')).toEqual(
        new Set([enrichmentKey('image', VISION_SENTINEL)])
      );
    });

    it('should format user message via PromptBuilder', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getPromptBuilderMock().formatUserMessage).toHaveBeenCalledWith(
        'Test message',
        context
      );
    });

    it('should retrieve relevant memories via MemoryRetriever', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getMemoryRetrieverMock().retrieveRelevantMemories).toHaveBeenCalledWith(
        personality,
        'search query',
        context,
        undefined // No configOverrides passed
      );
    });

    it('pre-pass boundary crosses the seam: oldestSelectedTs is ON the context WHEN retrieval runs', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      const shippedTs = new Date('2026-03-01T00:00:00.000Z');
      getContextWindowManagerMock().selectAndSerializeHistory.mockReturnValue({
        serializedHistory: '<chat_log/>',
        historyTokensUsed: 50,
        messagesIncluded: 1,
        messagesDropped: 2,
        crossChannelMessagesIncluded: 0,
        selectedEntries: [{ role: 'user', content: 'shipped', createdAt: shippedTs.toISOString() }],
      });
      // Snapshot AT CALL TIME — the context object is mutated in place, so a
      // post-hoc assertion on it would pass even if the wiring ran too late
      // (after retrieval) or never ran at all.
      let cutoffSeenByRetrieval: number | undefined | null = null;
      getMemoryRetrieverMock().retrieveRelevantMemories.mockImplementation(
        async (
          _p: unknown,
          _q: unknown,
          ctx: { stmLtmCutoffInputs?: { oldestSelectedTs?: number } }
        ) => {
          cutoffSeenByRetrieval = ctx.stmLtmCutoffInputs?.oldestSelectedTs ?? undefined;
          return { memories: [], freshModeEnabled: false };
        }
      );

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(cutoffSeenByRetrieval).toBe(shippedTs.getTime());
    });

    it('should build context window via ContextWindowManager', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // calculateHistoryBudget is no longer consulted: the history budget is
      // window − base − msg − memoryReserve, computed in the pre-pass BEFORE
      // retrieval (the STM/LTM dedup-hole fix); the reserve comes from
      // calculateMemoryBudget as before.
      expect(getContextWindowManagerMock().calculateMemoryBudget).toHaveBeenCalled();
      expect(getContextWindowManagerMock().selectAndSerializeHistory).toHaveBeenCalled();
    });

    it('should invoke LLM via LLMInvoker', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().invokeWithRetry).toHaveBeenCalled();
    });

    it("ships the budget allocation's FINAL human message — never a rebuild", async () => {
      // The final human message carries the selected memory/fact blocks in its
      // volatile prefix. An independent rebuild here would silently ship a
      // memory-less turn while the budget assumed otherwise — the exact bug
      // class the allocate-owns-currentMessage seam exists to prevent.
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const invokeArgs = getLLMInvokerMock().invokeWithRetry.mock.calls[0][0] as {
        messages: { content: unknown }[];
      };
      const lastHumanBuild = getPromptBuilderMock().buildHumanMessage.mock.results.at(-1)
        ?.value as { message: { content: unknown } };
      expect(invokeArgs.messages).toHaveLength(2);
      expect(invokeArgs.messages[1]).toBe(lastHumanBuild.message);
    });

    it('should return model name in response', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.modelUsed).toBe('test-model');
    });

    it('carries routedModel from the model invocation through to the RAG response', async () => {
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'AI response',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        response_metadata: { model_name: 'anthropic/claude-x' },
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.routedModel).toBe('anthropic/claude-x');
    });

    it('carries cacheReadTokens and cacheWriteTokens from the model invocation through to the RAG response', async () => {
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'AI response',
        usage_metadata: {
          input_tokens: 100,
          output_tokens: 50,
          input_token_details: { cache_read: 12, cache_creation: 4217 },
        },
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result).toMatchObject({ cacheReadTokens: 12, cacheWriteTokens: 4217 });
    });
  });

  describe('real messages (PR 2.3) — the invokeModelAndClean seam', () => {
    afterEach(() => {
      settingsState.realMessagesEnabled = false;
      settingsState.headerSpoofNeutralizeEnabled = false;
    });

    it('reads the realMessagesEnabled setting exactly once per turn (single-capture invariant)', async () => {
      // TASK-728's whole point: one read before Step 1, threaded everywhere.
      // A future second read site anywhere in the turn's call graph fails this
      // count, which a one-time grep audit cannot keep enforcing.
      settingsState.realMessagesEnabled = true;
      const personality = createMockPersonality();
      const context = createMockContext();
      // Flag-on so the count covers the mode with the most threaded consumers
      // (real-messages build + cross-channel), with the same window mock the
      // flag-on ordering test uses.
      getContextWindowManagerMock().selectAndSerializeHistory.mockReturnValue({
        serializedHistory: '<chat_log/>',
        historyTokensUsed: 50,
        messagesIncluded: 2,
        messagesDropped: 0,
        crossChannelMessagesIncluded: 1,
        selectedEntries: [
          {
            role: 'user',
            content: 'hi',
            personaId: 'persona-1',
            personaName: 'Vlad',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        crossChannelXml: '',
      });
      getSystemSettingSpy.mockClear();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const flagReads = getSystemSettingSpy.mock.calls.filter(
        ([key]) => key === 'realMessagesEnabled'
      );
      expect(flagReads).toHaveLength(1);
    });

    it('flag-off: still exactly one read per turn', async () => {
      // Companion polarity: a future flag-off-only code path that re-reads the
      // setting would be invisible to the flag-on count above.
      const personality = createMockPersonality();
      const context = createMockContext();
      getSystemSettingSpy.mockClear();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const flagReads = getSystemSettingSpy.mock.calls.filter(
        ([key]) => key === 'realMessagesEnabled'
      );
      expect(flagReads).toHaveLength(1);
    });

    it('reads the headerSpoofNeutralizeEnabled setting exactly once per turn (single-capture invariant)', async () => {
      settingsState.headerSpoofNeutralizeEnabled = true;
      const personality = createMockPersonality();
      const context = createMockContext();
      getSystemSettingSpy.mockClear();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const flagReads = getSystemSettingSpy.mock.calls.filter(
        ([key]) => key === 'headerSpoofNeutralizeEnabled'
      );
      expect(flagReads).toHaveLength(1);
    });

    it('headerSpoofNeutralizeEnabled flag-off: still exactly one read per turn', async () => {
      settingsState.headerSpoofNeutralizeEnabled = false;
      const personality = createMockPersonality();
      const context = createMockContext();
      getSystemSettingSpy.mockClear();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const flagReads = getSystemSettingSpy.mock.calls.filter(
        ([key]) => key === 'headerSpoofNeutralizeEnabled'
      );
      expect(flagReads).toHaveLength(1);
    });

    it('flag-off: ships [system, human] — byte-identical to today', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const invokeArgs = getLLMInvokerMock().invokeWithRetry.mock.calls[0][0] as {
        messages: BaseMessage[];
      };
      expect(invokeArgs.messages).toHaveLength(2);
      expect(invokeArgs.messages[0]).toBeInstanceOf(SystemMessage);
      expect(invokeArgs.messages[1]).toBeInstanceOf(HumanMessage);
    });

    it('flag-on: ships [system, crossChannelHuman, ...history, currentHuman] in exact order and roles', async () => {
      settingsState.realMessagesEnabled = true;
      const personality = createMockPersonality();
      const context = createMockContext();

      getContextWindowManagerMock().selectAndSerializeHistory.mockReturnValue({
        serializedHistory: '<chat_log/>',
        historyTokensUsed: 50,
        messagesIncluded: 2,
        messagesDropped: 0,
        crossChannelMessagesIncluded: 1,
        selectedEntries: [
          {
            role: 'user',
            content: 'hi',
            personaId: 'persona-1',
            personaName: 'Vlad',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            role: 'assistant',
            content: 'hello',
            personalityId: personality.id,
            personalityName: personality.name,
            createdAt: '2026-01-01T00:05:00.000Z',
          },
        ],
        crossChannelXml:
          '<prior_conversations>\n<channel_history>old chat</channel_history>\n</prior_conversations>',
      });

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const invokeArgs = getLLMInvokerMock().invokeWithRetry.mock.calls[0][0] as {
        messages: BaseMessage[];
      };
      const lastHumanBuild = getPromptBuilderMock().buildHumanMessage.mock.results.at(-1)
        ?.value as { message: BaseMessage };

      expect(invokeArgs.messages).toHaveLength(5);
      expect(invokeArgs.messages[0]).toBeInstanceOf(SystemMessage);
      expect(invokeArgs.messages[1]).toBeInstanceOf(HumanMessage);
      expect(String(invokeArgs.messages[1].content)).toContain('<prior_conversations>');
      expect(invokeArgs.messages[2]).toBeInstanceOf(HumanMessage);
      expect(String(invokeArgs.messages[2].content)).toContain('hi');
      expect(invokeArgs.messages[3]).toBeInstanceOf(AIMessage);
      expect(String(invokeArgs.messages[3].content)).toContain('hello');
      // The final human turn is STILL the budget allocation's own build —
      // never rebuilt, same invariant as the flag-off seam test above.
      expect(invokeArgs.messages[4]).toBe(lastHumanBuild.message);
    });

    it('flag-on with history but NO cross-channel: ships [system, ...history, currentHuman] with nothing spliced between system and history', async () => {
      settingsState.realMessagesEnabled = true;
      const personality = createMockPersonality();
      const context = createMockContext();

      getContextWindowManagerMock().selectAndSerializeHistory.mockReturnValue({
        serializedHistory: '<chat_log/>',
        historyTokensUsed: 30,
        messagesIncluded: 2,
        messagesDropped: 0,
        crossChannelMessagesIncluded: 0,
        selectedEntries: [
          {
            role: 'user',
            content: 'hi',
            personaId: 'persona-1',
            personaName: 'Vlad',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            role: 'assistant',
            content: 'hello',
            personalityId: personality.id,
            personalityName: personality.name,
            createdAt: '2026-01-01T00:05:00.000Z',
          },
        ],
        crossChannelXml: '',
      });

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const invokeArgs = getLLMInvokerMock().invokeWithRetry.mock.calls[0][0] as {
        messages: BaseMessage[];
      };

      // Four messages, no cross-channel element: history starts directly at
      // index 1. The empty-XML case must not splice an empty HumanMessage in.
      expect(invokeArgs.messages).toHaveLength(4);
      expect(invokeArgs.messages[0]).toBeInstanceOf(SystemMessage);
      expect(invokeArgs.messages[1]).toBeInstanceOf(HumanMessage);
      expect(String(invokeArgs.messages[1].content)).toContain('hi');
      expect(String(invokeArgs.messages[1].content)).not.toContain('<prior_conversations>');
      expect(invokeArgs.messages[2]).toBeInstanceOf(AIMessage);
      expect(String(invokeArgs.messages[2].content)).toContain('hello');
      expect(invokeArgs.messages[3]).toBeInstanceOf(HumanMessage);
    });

    it('flag-on with no cross-channel XML and no history: falls back to [system, human]', async () => {
      settingsState.realMessagesEnabled = true;
      const personality = createMockPersonality();
      const context = createMockContext();

      getContextWindowManagerMock().selectAndSerializeHistory.mockReturnValue({
        serializedHistory: '',
        historyTokensUsed: 0,
        messagesIncluded: 0,
        messagesDropped: 0,
        crossChannelMessagesIncluded: 0,
        selectedEntries: [],
        crossChannelXml: '',
      });

      await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const invokeArgs = getLLMInvokerMock().invokeWithRetry.mock.calls[0][0] as {
        messages: BaseMessage[];
      };
      expect(invokeArgs.messages).toHaveLength(2);
      expect(invokeArgs.messages[0]).toBeInstanceOf(SystemMessage);
      expect(invokeArgs.messages[1]).toBeInstanceOf(HumanMessage);
    });
  });

  describe('context window clamping', () => {
    afterEach(() => {
      // Restore the suite-wide default (unknown model → no clamp)
      vi.mocked(checkModelContextLength).mockResolvedValue(null);
    });

    it('should clamp the budget when the configured window exceeds the model cap', async () => {
      // The prod-incident shape: configured at the model's full context length
      vi.mocked(checkModelContextLength).mockResolvedValue(8192);
      const personality = createMockPersonality({ contextWindowTokens: 8192 });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // computeContextCap(8192) = 6144 (75% small-model headroom)
      expect(getContextWindowManagerMock().calculateMemoryBudget).toHaveBeenCalledWith(
        6144,
        expect.any(Number),
        expect.any(Number),
        expect.any(Number)
      );
    });

    it('should not clamp when configured below the model cap', async () => {
      vi.mocked(checkModelContextLength).mockResolvedValue(131072); // cap = 65536
      const personality = createMockPersonality({ contextWindowTokens: 8192 });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getContextWindowManagerMock().calculateMemoryBudget).toHaveBeenCalledWith(
        8192,
        expect.any(Number),
        expect.any(Number),
        expect.any(Number)
      );
    });

    it('should use the configured window unchanged when the model limit is unknown', async () => {
      vi.mocked(checkModelContextLength).mockResolvedValue(null);
      const personality = createMockPersonality({ contextWindowTokens: 8192 });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getContextWindowManagerMock().calculateMemoryBudget).toHaveBeenCalledWith(
        8192,
        expect.any(Number),
        expect.any(Number),
        expect.any(Number)
      );
    });
  });

  describe('memory retrieval integration', () => {
    it('should pass retrieved memories to prompt builder', async () => {
      const memories: MemoryDocument[] = [
        { pageContent: 'Memory 1', metadata: { id: 'm1' } },
        { pageContent: 'Memory 2', metadata: { id: 'm2' } },
      ];
      getMemoryRetrieverMock().retrieveRelevantMemories.mockResolvedValue({
        memories,
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Recall something', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getPromptBuilderMock().buildVolatilePrefix).toHaveBeenCalledWith({
        personality,
        relevantMemories: memories,
        facts: [],
        context,
        referencedMessagesFormatted: undefined,
      });
      expect(result.retrievedMemories).toBe(2);
    });

    it('flag-ON wiring: resolved personaId flows into fact retrieval; returned facts reach the prompt', async () => {
      // The seam that every other test leaves at facts:[] — a dropped facts
      // field, a wrong personaId, or an arg-order mismatch would pass them all.
      const facts = [{ statement: 'user is allergic to shellfish' }];
      vi.mocked(retrieveFactsForPrompt).mockResolvedValue(facts);
      getMemoryRetrieverMock().retrieveRelevantMemories.mockResolvedValue({
        memories: [],
        freshModeEnabled: false,
        personaId: 'persona-x',
      });
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'what am i allergic to?', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // personality.id + the MemoryRetriever-resolved personaId + the query cross
      // into the gate in the right order, plus the resolved sharing flag
      // (false here — no configOverrides in this fixture).
      expect(retrieveFactsForPrompt).toHaveBeenCalledWith(
        undefined, // factRetriever (createFactRetriever mocked → undefined)
        personality.id,
        'persona-x',
        expect.any(String),
        false
      );
      // The non-empty facts flow through the REAL ContentBudgetManager into the
      // prompt's <facts> block (default budget mocks let one fact fit).
      expect(getPromptBuilderMock().buildVolatilePrefix).toHaveBeenCalledWith(
        expect.objectContaining({ facts })
      );
    });

    it('should include participant personas in system prompt', async () => {
      // Key matches personaId, as the real map does. This test only asserts the
      // same Map reference is forwarded, so the key carries no weight here — but
      // a fixture whose shape has drifted from production reads as an example,
      // and the drifted one two tests down is what let a display-name assertion
      // look correct.
      const participantMap = new Map([
        ['persona-1', { personaId: 'persona-1', personaName: 'Alice', isActive: true }],
      ]);
      getMemoryRetrieverMock().getAllParticipantPersonas.mockResolvedValue(participantMap);

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // The roster crosses into the SYSTEM message now, so that is the seam
      // this wiring assertion has to watch.
      expect(getPromptBuilderMock().buildSystemMessage).toHaveBeenCalledWith(
        expect.objectContaining({ personality, context, participantPersonas: participantMap })
      );
      expect(getPromptBuilderMock().buildVolatilePrefix).toHaveBeenCalledWith({
        personality,
        relevantMemories: expect.any(Array),
        facts: [],
        context,
        referencedMessagesFormatted: undefined,
      });
    });

    it('should NOT add personas resolved from personality fields to participants', async () => {
      // Regression: personality static fields (systemPrompt, conversationalExamples, etc.)
      // may contain `@username` references that resolve to real persona records. Those
      // resolved personas must NOT be injected into the participants list — only users
      // actually present in the live conversation (chat-log scan + current-message
      // @mentions) should appear there. Including a referenced user's `about_user`
      // content in another user's prompt context is a privacy leak.
      // Keyed by personaId, matching what getAllParticipantPersonas really
      // returns. The mock is wholesale here, so any key would "work" — but a
      // fixture whose shape differs from production is how the assertion below
      // came to test a display name in the first place.
      const activeOnly = new Map([
        ['persona-active', { personaId: 'persona-active', personaName: 'Speaker', isActive: true }],
      ]);
      getMemoryRetrieverMock().getAllParticipantPersonas.mockResolvedValue(activeOnly);

      // Personality field resolution returns a foreign persona (e.g. someone named in a
      // `conversational_examples` entry like "Channeled message for @Foreign:")
      getUserReferenceResolverMock().resolvePersonalityReferences.mockResolvedValue({
        resolvedPersonality: createMockPersonality(),
        resolvedPersonas: [
          {
            personaId: 'persona-foreign',
            personaName: 'Foreign',
            preferredName: 'Foreign',
            pronouns: 'they/them',
            content: 'PRIVATE about_user content that must not leak',
          },
        ],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const call = getPromptBuilderMock().buildSystemMessage.mock.calls[0]?.[0] as
        { participantPersonas: Map<string, { personaId: string; content?: string }> } | undefined;
      expect(call).toBeDefined();
      const participants = call!.participantPersonas;
      // This map is keyed by resolvedPersonaId (a UUID), never by personaName —
      // 'Foreign' is the fixture's personaName and can NEVER be a key, so a
      // 'Foreign' key-presence check passes whether or not the leak exists. A
      // real leak would insert the foreign persona under its personaId
      // ('persona-foreign'), so that is the key this test pins.
      expect(participants.has('persona-foreign')).toBe(false);
      // Defense in depth: foreign content must not appear under any key, in
      // case a leak inserts under some OTHER key than personaId.
      const allContent = Array.from(participants.values())
        .map(p => p.content ?? '')
        .join('|');
      expect(allContent).not.toContain('PRIVATE about_user content');
      // Active speaker is still present (sanity)
      expect(participants.get('persona-active')?.personaId).toBe('persona-active');
    });

    it('should handle empty memory results gracefully', async () => {
      getMemoryRetrieverMock().retrieveRelevantMemories.mockResolvedValue({
        memories: [],
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'New topic', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.retrievedMemories).toBe(0);
      expect(result.content).toBe('AI response');
    });
  });

  describe('LTM storage integration', () => {
    it('should store interaction to LTM when persona exists', async () => {
      getMemoryRetrieverMock().getUserPersonaForPersonality.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Remember this', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'content for storage',
          aiResponse: 'AI response',
          context,
          personaId: 'persona-123',
          thinkingContent: undefined,
        })
      );
    });

    it('should forward thinkingContent to storeInteraction and deferredMemoryData', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'AI response',
        additional_kwargs: { reasoning: 'Model reasoning trace' },
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Remember this', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'content for storage',
          aiResponse: 'AI response',
          context,
          personaId: 'persona-123',
          thinkingContent: 'Model reasoning trace',
        })
      );

      const deferredResult = await service.generateResponse(personality, 'Remember this', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });
      expect(deferredResult.deferredMemoryData?.thinkingContent).toBe('Model reasoning trace');
    });

    describe('quoted references in the stored memory', () => {
      const quotedContext = (context: ReturnType<typeof createMockContext>) => ({
        ...context,
        referencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: 'ref-1',
            discordUserId: 'user-1',
            authorUsername: 'quoted',
            authorDisplayName: 'Quoted',
            content: 'the quoted text',
            embeds: '',
            timestamp: '2026-07-31T12:00:00.000Z',
            locationContext: '',
          },
        ],
      });

      it('stores the storage text of a quote, never the search text, on the immediate path', async () => {
        getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
          personaId: 'persona-123',
          freshModeEnabled: false,
        });

        await service.generateResponse(
          createMockPersonality(),
          'Remember this',
          quotedContext(createMockContext()),
          { providerRoutingOptOut: false, keyProvenance: 'user', effectiveTier: 'paid' }
        );

        const stored = getLongTermMemoryServiceMock().storeInteraction.mock.calls[0]?.[0] as {
          userMessage: string;
        };
        expect(stored.userMessage).toContain('[Referenced content: reference text for storage]');
        expect(stored.userMessage).not.toContain('reference text for search');
      });

      it('stores the storage text of a quote, never the search text, on the deferred path', async () => {
        getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
          personaId: 'persona-123',
          freshModeEnabled: false,
        });

        const result = await service.generateResponse(
          createMockPersonality(),
          'Remember this',
          quotedContext(createMockContext()),
          {
            providerRoutingOptOut: false,
            keyProvenance: 'user',
            effectiveTier: 'paid',
            skipMemoryStorage: true,
          }
        );

        const embedded = result.deferredMemoryData?.contentForEmbedding ?? '';
        expect(embedded).toContain('[Referenced content: reference text for storage]');
        expect(embedded).not.toContain('reference text for search');
      });
    });

    it('should skip LTM storage when no persona found', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue(null);

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLongTermMemoryServiceMock().storeInteraction).not.toHaveBeenCalled();
    });

    it('should store LTM to resolved persona when configOverrides specifies shared memories', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-456',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'content for storage',
          aiResponse: 'AI response',
          context,
          personaId: 'persona-456',
          thinkingContent: undefined,
        })
      );
    });

    it('should return userMessageContent for bot-client storage', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.userMessageContent).toBe('content for storage');
    });

    it('should skip LTM storage when incognito mode is active', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext({
        turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
      });

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // LTM storage should NOT have been called
      expect(getLongTermMemoryServiceMock().storeInteraction).not.toHaveBeenCalled();
      // Response should indicate incognito mode was active
      expect(result.incognitoModeActive).toBe(true);
    });

    describe('incognitoKind', () => {
      const options = {
        keyProvenance: 'user',
        effectiveTier: 'paid',
        providerRoutingOptOut: false,
      } as const;

      const LEAVES_NO_TRACE = { usesPast: true, leavesTrace: false, knowsYou: true };

      it('is session for the requester /memory incognito session', async () => {
        const result = await service.generateResponse(
          createMockPersonality(),
          'Test',
          createMockContext({ turnMode: LEAVES_NO_TRACE }),
          options
        );

        expect(result.incognitoKind).toBe('session');
      });

      it('is summon for an anonymous summon, even beside a live session', async () => {
        const result = await service.generateResponse(
          createMockPersonality(),
          'Test',
          createMockContext({ summonAnonymity: { kind: 'incognito' }, turnMode: LEAVES_NO_TRACE }),
          options
        );

        expect(result.incognitoKind).toBe('summon');
      });

      it('is absent when the turn was not incognito', async () => {
        const result = await service.generateResponse(
          createMockPersonality(),
          'Test',
          createMockContext(),
          options
        );

        expect(result.incognitoKind).toBeUndefined();
      });

      it('a reroll with skipMemoryWrite skips storage, reports session, and keeps the persona', async () => {
        const context = createMockContext({
          reroll: {
            rowId: 'row-1',
            attemptId: 'attempt-1',
            payerUserId: 'operator-999',
            skipMemoryWrite: true,
          },
        });

        const result = await service.generateResponse(
          createMockPersonality(),
          'Test',
          context,
          options
        );

        expect(getLongTermMemoryServiceMock().storeInteraction).not.toHaveBeenCalled();
        expect(result.incognitoModeActive).toBe(true);
        expect(result.incognitoKind).toBe('session');
        expect(context.summonAnonymity?.kind).not.toBe('incognito');
      });
    });

    it('should return incognitoModeActive false when not in incognito', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.incognitoModeActive).toBe(false);
    });

    it('should defer memory storage when skipMemoryStorage is true', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      // Memory should NOT be stored immediately
      expect(getLongTermMemoryServiceMock().storeInteraction).not.toHaveBeenCalled();

      // But deferredMemoryData should be populated
      expect(result.deferredMemoryData).toBeDefined();
      expect(result.deferredMemoryData?.personaId).toBe('persona-123');
      expect(result.deferredMemoryData?.responseContent).toBe('AI response');
      expect(result.deferredMemoryData?.contentForEmbedding).toBe('content for storage');
    });

    it('should store memory immediately when skipMemoryStorage is false (default)', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: false,
      });

      // Memory should be stored immediately
      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledOnce();

      // deferredMemoryData should NOT be populated
      expect(result.deferredMemoryData).toBeUndefined();
    });

    it('should skip LTM storage when the summon is incognito', async () => {
      const personality = createMockPersonality();
      const context = createMockContext({ summonAnonymity: { kind: 'incognito' } });

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // LTM storage should NOT have been called
      expect(getLongTermMemoryServiceMock().storeInteraction).not.toHaveBeenCalled();
      // Response should indicate incognito mode was active
      expect(result.incognitoModeActive).toBe(true);
    });

    it('should not return deferredMemoryData when the summon is incognito', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext({ summonAnonymity: { kind: 'incognito' } });

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      // Even with skipMemoryStorage, no deferredMemoryData for an incognito summon
      expect(result.deferredMemoryData).toBeUndefined();
      expect(result.incognitoModeActive).toBe(true);
    });

    it('should not return deferredMemoryData when incognito mode is active', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext({
        turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
      });

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      // Even with skipMemoryStorage: true, no deferredMemoryData when incognito
      expect(result.deferredMemoryData).toBeUndefined();
      expect(result.incognitoModeActive).toBe(true);
    });

    it('should not return deferredMemoryData when no persona found', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue(null);

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      // No persona = no memory data
      expect(result.deferredMemoryData).toBeUndefined();
      expect(getLongTermMemoryServiceMock().storeInteraction).not.toHaveBeenCalled();
    });

    it('builds skippedDeferredMemories per skipped author from rawConversationHistory and drops missing history rows without failing', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockImplementation(
        async (userId: string) => ({
          personaId: `persona-for-${userId}`,
          freshModeEnabled: false,
        })
      );

      const personality = createMockPersonality();
      const context = createMockContext({
        userId: 'user-survivor',
        triggerMessageId: 'msg-survivor',
        skippedMessages: [
          {
            messageId: 'msg-skip-1',
            authorId: 'user-skip-1',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
          { messageId: 'msg-missing', authorId: 'user-missing' },
          {
            messageId: 'msg-skip-2',
            authorId: 'user-skip-2',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
        ],
        rawConversationHistory: [
          {
            role: 'user',
            content: 'First skipped activation message',
            discordMessageId: ['msg-skip-1'],
            personaId: 'persona-for-user-skip-1',
          },
          {
            role: 'user',
            content: 'Second skipped activation message',
            discordMessageId: ['msg-skip-2'],
            personaId: 'persona-for-user-skip-2',
          },
        ],
      });

      const result = await service.generateResponse(personality, 'Survivor message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      expect(result.deferredMemoryData).toMatchObject({
        personaId: 'persona-for-user-survivor',
        contentForEmbedding: 'content for storage',
        responseContent: 'AI response',
      });
      expect(result.skippedDeferredMemories).toEqual([
        {
          messageId: 'msg-skip-1',
          authorId: 'user-skip-1',
          deferredData: {
            personaId: 'persona-for-user-skip-1',
            contentForEmbedding: 'First skipped activation message',
            responseContent: 'AI response',
          },
        },
        {
          messageId: 'msg-skip-2',
          authorId: 'user-skip-2',
          deferredData: {
            personaId: 'persona-for-user-skip-2',
            contentForEmbedding: 'Second skipped activation message',
            responseContent: 'AI response',
          },
        },
      ]);
    });

    it('builds no skipped-author memory when the survivor leaves no trace, whatever the skipped authors are', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockImplementation(
        async (userId: string) => ({
          personaId: `persona-for-${userId}`,
          freshModeEnabled: false,
        })
      );

      const personality = createMockPersonality();
      const context = createMockContext({
        userId: 'user-primary-incog',
        turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
        triggerMessageId: 'msg-survivor',
        skippedMessages: [
          {
            messageId: 'msg-skip-incog',
            authorId: 'user-skip-incog',
            turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
          },
          {
            messageId: 'msg-skip-public',
            authorId: 'user-skip-public',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
        ],
        rawConversationHistory: [
          {
            role: 'user',
            content: 'Incognito skipped text',
            discordMessageId: ['msg-skip-incog'],
            personaId: 'persona-for-user-skip-incog',
          },
          {
            role: 'user',
            content: 'Public skipped text',
            discordMessageId: ['msg-skip-public'],
            personaId: 'persona-for-user-skip-public',
          },
        ],
      });

      const result = await service.generateResponse(personality, 'Survivor text', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      // Primary author was in incognito -> no primary deferredMemoryData
      expect(result.incognitoModeActive).toBe(true);
      expect(result.deferredMemoryData).toBeUndefined();
      // The job runs under a no-trace mode, so no skipped author's memory is built, the public one included
      expect(result.skippedDeferredMemories).toBeUndefined();
    });

    it('builds skipped-author memory only for the permissive entry under a permissive survivor', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockImplementation(
        async (userId: string) => ({
          personaId: `persona-for-${userId}`,
          freshModeEnabled: false,
        })
      );

      const personality = createMockPersonality();
      const context = createMockContext({
        userId: 'user-primary',
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        triggerMessageId: 'msg-survivor',
        skippedMessages: [
          {
            messageId: 'msg-skip-trace',
            authorId: 'user-skip-trace',
            turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
          },
          {
            messageId: 'msg-skip-public',
            authorId: 'user-skip-public',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
        ],
        rawConversationHistory: [
          {
            role: 'user',
            content: 'No-trace skipped text',
            discordMessageId: ['msg-skip-trace'],
            personaId: 'persona-for-user-skip-trace',
          },
          {
            role: 'user',
            content: 'Public skipped text',
            discordMessageId: ['msg-skip-public'],
            personaId: 'persona-for-user-skip-public',
          },
        ],
      });

      const result = await service.generateResponse(personality, 'Survivor text', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      expect(result.incognitoModeActive).toBe(false);
      expect(result.skippedDeferredMemories).toEqual([
        {
          messageId: 'msg-skip-public',
          authorId: 'user-skip-public',
          deferredData: {
            personaId: 'persona-for-user-skip-public',
            contentForEmbedding: 'Public skipped text',
            responseContent: 'AI response',
          },
        },
      ]);
    });

    it('drops a skipped message whose history row belongs to a different persona (ownership guard)', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockImplementation(
        async (userId: string) => ({
          personaId: `persona-for-${userId}`,
          freshModeEnabled: false,
        })
      );

      const personality = createMockPersonality();
      const context = createMockContext({
        userId: 'user-survivor',
        triggerMessageId: 'msg-survivor',
        skippedMessages: [
          {
            messageId: 'msg-skip-good',
            authorId: 'user-skip-good',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
          {
            messageId: 'msg-skip-collided',
            authorId: 'user-skip-other',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
        ],
        rawConversationHistory: [
          {
            role: 'user',
            content: 'A good skipped trigger text',
            discordMessageId: ['msg-skip-good'],
            personaId: 'persona-for-user-skip-good',
          },
          {
            // Row resolves by id but carries a DIFFERENT persona than the one
            // resolved for user-skip-other — must not be attributed to them.
            role: 'user',
            content: 'Someone else collided text',
            discordMessageId: ['msg-skip-collided'],
            personaId: 'persona-for-someone-else',
          },
        ],
      });

      const result = await service.generateResponse(personality, 'Survivor text', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      expect(result.skippedDeferredMemories).toEqual([
        {
          messageId: 'msg-skip-good',
          authorId: 'user-skip-good',
          deferredData: {
            personaId: 'persona-for-user-skip-good',
            contentForEmbedding: 'A good skipped trigger text',
            responseContent: 'AI response',
          },
        },
      ]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          personalityId: personality.id,
          droppedCount: 1,
          totalSkipped: 2,
        }),
        expect.any(String)
      );
    });

    it('isolates per-item rejections during skipped-memory build, dropping failing items with a counts-only log while returning the generation response and surviving items', async () => {
      // The skipped author's memory build rejects; the other entries build normally.
      const persistence = (service as unknown as { memoryPersistence: MemoryPersistenceService })
        .memoryPersistence;
      const realBuildDeferred = persistence.buildDeferredMemoryData.bind(persistence);
      const buildDeferredSpy = vi
        .spyOn(persistence, 'buildDeferredMemoryData')
        .mockImplementation(async args => {
          if (args.context.userId === 'user-skip-redis-err') {
            throw new Error('Persistence blip');
          }
          return realBuildDeferred(args);
        });
      onTestFinished(() => buildDeferredSpy.mockRestore());

      getMemoryRetrieverMock().resolvePersonaForMemory.mockImplementation(
        async (userId: string) => {
          if (userId === 'user-skip-db-err') {
            throw new Error('DB persona lookup blip');
          }
          return {
            personaId: `persona-for-${userId}`,
            freshModeEnabled: false,
          };
        }
      );

      const personality = createMockPersonality();
      const context = createMockContext({
        userId: 'user-survivor',
        triggerMessageId: 'msg-survivor',
        skippedMessages: [
          {
            messageId: 'msg-skip-redis-err',
            authorId: 'user-skip-redis-err',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
          {
            messageId: 'msg-skip-ok',
            authorId: 'user-skip-ok',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
          {
            messageId: 'msg-skip-db-err',
            authorId: 'user-skip-db-err',
            turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          },
        ],
        rawConversationHistory: [
          {
            role: 'user',
            content: 'Skipped message with Redis incognito failure',
            discordMessageId: ['msg-skip-redis-err'],
            personaId: 'persona-for-user-skip-redis-err',
          },
          {
            role: 'user',
            content: 'Surviving skipped message',
            discordMessageId: ['msg-skip-ok'],
            personaId: 'persona-for-user-skip-ok',
          },
          {
            role: 'user',
            content: 'Skipped message with DB persona resolve failure',
            discordMessageId: ['msg-skip-db-err'],
            personaId: 'persona-for-user-skip-db-err',
          },
        ],
      });

      const result = await service.generateResponse(personality, 'Survivor text', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        skipMemoryStorage: true,
      });

      expect(result.content).toBe('AI response');
      expect(result.deferredMemoryData).toMatchObject({
        personaId: 'persona-for-user-survivor',
        contentForEmbedding: 'content for storage',
        responseContent: 'AI response',
      });
      expect(result.skippedDeferredMemories).toEqual([
        {
          messageId: 'msg-skip-ok',
          authorId: 'user-skip-ok',
          deferredData: {
            personaId: 'persona-for-user-skip-ok',
            contentForEmbedding: 'Surviving skipped message',
            responseContent: 'AI response',
          },
        },
      ]);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          personalityId: personality.id,
          skippedMessageId: 'msg-skip-redis-err',
          skippedAuthorId: 'user-skip-redis-err',
        }),
        expect.any(String)
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          personalityId: personality.id,
          skippedMessageId: 'msg-skip-db-err',
          skippedAuthorId: 'user-skip-db-err',
        }),
        expect.any(String)
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          personalityId: personality.id,
          droppedCount: 2,
          totalSkipped: 3,
        }),
        expect.any(String)
      );
    });
  });

  describe('storeDeferredMemory', () => {
    it('should store memory using deferred data', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      const deferredData = {
        contentForEmbedding: 'user message content',
        responseContent: 'AI response content',
        personaId: 'persona-456',
      };

      await service.storeDeferredMemory(personality, context, deferredData);

      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'user message content',
          aiResponse: 'AI response content',
          context,
          personaId: 'persona-456',
          thinkingContent: undefined,
        })
      );
    });
  });

  describe('referenced messages included in LTM search query', () => {
    it('should format referenced messages when present', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'ref-1',
          discordUserId: 'author-1',
          authorUsername: 'alice',
          authorDisplayName: 'Alice',
          content: 'Original message content',
          embeds: '',
          timestamp: new Date().toISOString(),
          locationContext: 'Server/Channel',
        },
      ];
      const context = createMockContext({ referencedMessages });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Reply to this', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Includes preprocessedAttachments (undefined) and renderContext for BYOK support
      expect(getReferencedMessageFormatterMock().formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        personality,
        false,
        undefined,
        expect.objectContaining({
          userApiKey: undefined,
          allPersonalityNames: new Set(['Test Bot']),
        })
      );
    });

    it('should include reference text in search query', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'ref-1',
          discordUserId: 'author-1',
          authorUsername: 'carol',
          authorDisplayName: 'Carol',
          content: 'Referenced content',
          embeds: '',
          timestamp: new Date().toISOString(),
          locationContext: 'Server/Channel',
        },
      ];
      const context = createMockContext({ referencedMessages });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Follow up', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getPromptBuilderMock().buildSearchQuery).toHaveBeenCalledWith(
        'formatted user message',
        expect.any(Array),
        'reference text for search',
        undefined
      );
    });

    it('should include formatted references in system prompt', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'ref-1',
          discordUserId: 'author-1',
          authorUsername: 'dave',
          authorDisplayName: 'Dave',
          content: 'Important context',
          embeds: '',
          timestamp: new Date().toISOString(),
          locationContext: 'Server/Channel',
        },
      ];
      const context = createMockContext({ referencedMessages });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Respond to Dave', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getPromptBuilderMock().buildVolatilePrefix).toHaveBeenCalledWith({
        personality,
        relevantMemories: expect.any(Array),
        facts: [],
        context,
        referencedMessagesFormatted: 'formatted references',
      });
    });

    it('should not format references when none present', async () => {
      const context = createMockContext({ referencedMessages: undefined });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getReferencedMessageFormatterMock().formatReferencedMessages).not.toHaveBeenCalled();
    });

    it('should not format references when array is empty', async () => {
      const context = createMockContext({ referencedMessages: [] });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getReferencedMessageFormatterMock().formatReferencedMessages).not.toHaveBeenCalled();
    });
  });

  describe('media content (images/audio) included in LTM search query', () => {
    it('should process image attachments', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          name: 'photo.png',
          size: 1024,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'What is this?', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Options bag carries isGuestMode (false), userApiKey (undefined),
      // elevenlabsApiKey (undefined), and a loggingContext with userId/apiKeySource
      // for diagnostic enrichment.
      expect(mockProcessAttachments).toHaveBeenCalledWith(
        attachments,
        personality,
        expect.objectContaining({
          isGuestMode: false,
          loggingContext: expect.objectContaining({ apiKeySource: 'system' }),
        })
      );
    });

    it('should process audio attachments', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice.ogg',
          size: 2048,
          isVoiceMessage: true,
          duration: 5.5,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      await service.generateResponse(personality, '', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockProcessAttachments).toHaveBeenCalledWith(
        attachments,
        personality,
        expect.objectContaining({
          isGuestMode: false,
          loggingContext: expect.objectContaining({ apiKeySource: 'system' }),
        })
      );
    });

    it('should include processed attachments in search query', async () => {
      const processedAttachments = [
        {
          type: AttachmentType.Image,
          description: 'A photo of a cat',
          metadata: { url: 'https://example.com/cat.png', name: 'cat.png' },
        },
      ];
      mockProcessAttachments.mockResolvedValue(processedAttachments);

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/cat.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          name: 'cat.png',
          size: 1024,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'What do you see?', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getPromptBuilderMock().buildSearchQuery).toHaveBeenCalledWith(
        'formatted user message',
        processedAttachments,
        undefined,
        undefined
      );
    });

    it('should include processed attachments in human message', async () => {
      const processedAttachments = [
        {
          type: AttachmentType.Audio,
          description: 'User says hello in the voice message',
          metadata: {
            url: 'https://example.com/voice.ogg',
            name: 'voice.ogg',
            isVoiceMessage: true,
            duration: 2.0,
          },
        },
      ];
      mockProcessAttachments.mockResolvedValue(processedAttachments);

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice.ogg',
          size: 2048,
          isVoiceMessage: true,
          duration: 2.0,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      await service.generateResponse(personality, '', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Uses expect.objectContaining to focus on key parameters without being brittle
      // to implementation details (e.g., referencedMessagesDescriptions can be undefined)
      expect(getPromptBuilderMock().buildHumanMessage).toHaveBeenCalledWith(
        'formatted user message',
        processedAttachments,
        expect.objectContaining({
          activePersonaName: undefined,
          activePersonaId: undefined,
          discordUsername: undefined,
          personalityName: 'TestBot',
        })
      );
    });

    it('should return attachment descriptions in response', async () => {
      const processedAttachments = [
        {
          type: AttachmentType.Image,
          description: 'A beautiful sunset',
          metadata: { url: 'https://example.com/sunset.jpg', name: 'sunset.jpg' },
        },
      ];
      mockProcessAttachments.mockResolvedValue(processedAttachments);

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/sunset.jpg',
          contentType: CONTENT_TYPES.IMAGE_JPG,
          name: 'sunset.jpg',
          size: 5000,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      const result = await service.generateResponse(personality, 'Describe', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.attachmentDescriptions).toContain('sunset.jpg');
      expect(result.attachmentDescriptions).toContain('A beautiful sunset');
    });

    it('should not process attachments when none present', async () => {
      const context = createMockContext({ attachments: undefined });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'No attachments', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockProcessAttachments).not.toHaveBeenCalled();
    });

    it('should not process attachments when array is empty', async () => {
      const context = createMockContext({ attachments: [] });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Empty attachments', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockProcessAttachments).not.toHaveBeenCalled();
    });

    it('should use preprocessed attachments instead of calling processAttachments', async () => {
      const preprocessedAttachments = [
        {
          type: AttachmentType.Image,
          description: 'A scenic mountain landscape from preprocessing job',
          originalUrl: 'https://example.com/image.png',
          metadata: {
            url: 'https://example.com/image.png',
            name: 'image.png',
            contentType: CONTENT_TYPES.IMAGE_PREFIX + '/png',
            size: 1000,
          },
        },
      ];

      const context = createMockContext({
        attachments: [
          {
            url: 'https://example.com/image.png',
            name: 'image.png',
            contentType: CONTENT_TYPES.IMAGE_PREFIX + '/png',
            size: 1000,
          },
        ],
        preprocessedAttachments,
      });
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Check this image', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockProcessAttachments).not.toHaveBeenCalled();
      expect(getPromptBuilderMock().buildSearchQuery).toHaveBeenCalledWith(
        expect.any(String),
        preprocessedAttachments,
        undefined,
        undefined
      );
    });

    it('should process extended context image attachments without errors', async () => {
      const preprocessedExtendedContextAttachments = [
        {
          type: AttachmentType.Image,
          description: 'A cat sitting on a couch',
          originalUrl: 'https://example.com/cat.jpg',
          metadata: {
            url: 'https://example.com/cat.jpg',
            name: 'cat.jpg',
            contentType: CONTENT_TYPES.IMAGE_PREFIX + '/jpeg',
            size: 2000,
          },
        },
        {
          type: AttachmentType.Image,
          description: 'A dog playing in the park',
          originalUrl: 'https://example.com/dog.jpg',
          metadata: {
            url: 'https://example.com/dog.jpg',
            name: 'dog.jpg',
            contentType: CONTENT_TYPES.IMAGE_PREFIX + '/jpeg',
            size: 3000,
          },
        },
      ];

      const context = createMockContext({
        preprocessedExtendedContextAttachments,
      });
      const personality = createMockPersonality();

      // Should not throw and should complete normally
      const result = await service.generateResponse(
        personality,
        'What images did you see?',
        context,
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      expect(result.content).toBe('AI response');
    });

    it('should handle empty extended context attachments gracefully', async () => {
      const context = createMockContext({
        preprocessedExtendedContextAttachments: [],
      });
      const personality = createMockPersonality();

      const result = await service.generateResponse(personality, 'No images', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.content).toBe('AI response');
    });
  });

  describe('censored response retry behavior in full RAG flow', () => {
    it('should delegate retry logic to LLMInvoker', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().invokeWithRetry).toHaveBeenCalled();
    });

    it('should pass correct model parameters to LLMInvoker', async () => {
      const personality = createMockPersonality({ model: 'claude-3-sonnet', temperature: 0.9 });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'claude-3-sonnet',
          apiKey: undefined,
          temperature: 0.9,
        })
      );
    });

    it('forwards providerRoutingOptOut through invokeModelAndClean into the getModel config (user key, OpenRouter)', async () => {
      const personality = createMockPersonality({ provider: 'openrouter' });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        userApiKey: 'user-api-key-123',
        providerRoutingOptOut: true,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({ skipProviderRouting: true })
      );
    });

    it('keeps routing pinned at the getModel config when the opt-out is off', async () => {
      const personality = createMockPersonality({ provider: 'openrouter' });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        userApiKey: 'user-api-key-123',
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const config = getLLMInvokerMock().getModel.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('skipProviderRouting');
    });

    it('should pass user API key when provided', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      const userApiKey = 'user-api-key-123';

      await service.generateResponse(personality, 'Test', context, {
        userApiKey,
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'test-model',
          apiKey: userApiKey,
          temperature: 0.7,
        })
      );
    });

    it('should pass all sampling parameters to LLMInvoker', async () => {
      const personality = createMockPersonality({
        model: 'claude-3-sonnet',
        provider: 'openrouter',
        temperature: 0.8,
        topP: 0.95,
        topK: 50,
        frequencyPenalty: 0.5,
        presencePenalty: 0.3,
        repetitionPenalty: 1.1,
        maxTokens: 4096,
      });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'claude-3-sonnet',
          temperature: 0.8,
          topP: 0.95,
          topK: 50,
          frequencyPenalty: 0.5,
          presencePenalty: 0.3,
          repetitionPenalty: 1.1,
          maxTokens: 4096,
        })
      );
    });

    it('should pass advanced sampling parameters to LLMInvoker', async () => {
      const personality = createMockPersonality({
        model: 'openrouter/deepseek-r1',
        provider: 'openrouter',
        minP: 0.1,
        topA: 0.5,
        seed: 42,
      });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'openrouter/deepseek-r1',
          minP: 0.1,
          topA: 0.5,
          seed: 42,
        })
      );
    });

    it('should pass the thinking level for reasoning models', async () => {
      const personality = createMockPersonality({
        model: 'openrouter/deepseek-r1',
        provider: 'openrouter',
        thinking: 'high',
      });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'openrouter/deepseek-r1',
          thinking: 'high',
        })
      );
    });

    it('should pass OpenRouter-specific parameters to LLMInvoker', async () => {
      const personality = createMockPersonality({
        model: 'openrouter/gpt-4o',
        provider: 'openrouter',
        transforms: ['middle-out'],
        route: 'fallback',
        verbosity: 'high',
      });
      const context = createMockContext();

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().getModel).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'openrouter/gpt-4o',
          transforms: ['middle-out'],
          route: 'fallback',
          verbosity: 'high',
        })
      );
    });

    it('should pass image and audio counts for timeout calculation', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/img1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          name: 'img1.png',
          size: 1000,
        },
        {
          url: 'https://example.com/img2.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          name: 'img2.png',
          size: 1000,
        },
        {
          url: 'https://example.com/voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice.ogg',
          size: 2000,
          isVoiceMessage: true,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      await service.generateResponse(personality, '', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().invokeWithRetry).toHaveBeenCalledWith({
        model: expect.anything(),
        messages: expect.any(Array),
        modelName: 'test-model',
        // Exact, not a union: this call passes no userApiKey and no
        // isGuestMode, so the identity is deterministically 'system'. The old
        // (user:|system) union was the blind spot that let a retargeted call
        // scope as the wrong identity while staying green.
        cacheKeyId: 'system',
        imageCount: 2,
        audioCount: 1,
        // Forwarded from getModel's ChatModelResult; the mock's default model
        // is OpenRouter-shaped. Listed rather than relaxing the matcher to
        // objectContaining — the exactness above is load-bearing, so a new
        // field crossing this seam should have to be acknowledged here.
        expectsRawResponse: true,
        // The routed provider, resolved from the personality's provider — it
        // gates the OpenRouter-scoped invalid-key doom mark in LLMInvoker.
        provider: AIProvider.OpenRouter,
      });
    });

    it('scopes cacheKeyId to the BILLING identity: a system-key retarget (isGuestMode) crosses as system, never user', async () => {
      // Prod regression (ref mrecl8grjuc): the quota fallback rerouted a
      // credit-exhausted user to openrouter/free on the SYSTEM key, but the
      // invocation derived its cache identity from key PRESENCE and scoped as
      // user:<id> — so the user's own cached 402 short-circuited the very
      // fallback chosen to dodge it. This asserts what actually crosses the
      // LLMInvoker seam on a retargeted call.
      const context = createMockContext();
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Test', context, {
        userApiKey: 'sk-or-system-key-passed-as-string',
        isGuestMode: true,
        providerRoutingOptOut: false,
        keyProvenance: 'system',
        effectiveTier: 'free',
      });

      expect(getLLMInvokerMock().invokeWithRetry).toHaveBeenCalledWith(
        expect.objectContaining({ cacheKeyId: 'system' })
      );
    });

    it('scopes cacheKeyId as user:<id> for a genuine BYOK route (isGuestMode false)', async () => {
      const context = createMockContext();
      const personality = createMockPersonality();

      await service.generateResponse(personality, 'Test', context, {
        userApiKey: 'sk-or-users-own-key',
        isGuestMode: false,
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(getLLMInvokerMock().invokeWithRetry).toHaveBeenCalledWith(
        expect.objectContaining({ cacheKeyId: `user:${context.userId}` })
      );
    });

    it("resolves a reroll's vision auth as the payer", async () => {
      mockResolveVisionConfig.mockResolvedValue({ kind: 'unavailable' });
      const serviceWithResolver = new ConversationalRAGService(
        mockPrisma,
        undefined,
        undefined,
        {} as unknown as ApiKeyResolver
      );
      const context = createMockContext({
        reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'operator-999' },
      });

      await serviceWithResolver.generateResponse(createMockPersonality(), 'Test', context, {
        userApiKey: 'main-model-key',
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        effectiveProvider: AIProvider.ZaiCoding,
      });

      expect(mockResolveVisionConfig).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'operator-999' })
      );
    });

    it('should propagate LLMInvoker errors', async () => {
      getLLMInvokerMock().invokeWithRetry.mockRejectedValue(new Error('All retries exhausted'));

      const personality = createMockPersonality();
      const context = createMockContext();

      await expect(
        service.generateResponse(personality, 'Test', context, {
          providerRoutingOptOut: false,
          keyProvenance: 'user',
          effectiveTier: 'paid',
        })
      ).rejects.toThrow('All retries exhausted');
    });
  });

  describe('name collision disambiguation', () => {
    it('should pass discordUsername to replacePromptPlaceholders for response cleanup', async () => {
      const personality = createMockPersonality({ name: 'Lila' });
      const context = createMockContext({
        userName: 'TestUser',
        activePersonaName: 'Lila',
        discordUsername: 'lbds137',
      });

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockReplacePromptPlaceholders).toHaveBeenCalledWith(
        'AI response',
        'TestUser',
        'Lila',
        'lbds137'
      );
    });

    it('should use activePersonaName when userName is empty', async () => {
      const personality = createMockPersonality({ name: 'TestBot' });
      const context = createMockContext({
        userName: '',
        activePersonaName: 'Alice',
        discordUsername: 'alice123',
      });

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockReplacePromptPlaceholders).toHaveBeenCalledWith(
        'AI response',
        'Alice',
        'TestBot',
        'alice123'
      );
    });

    it('should use default "User" when both userName and activePersonaName are empty', async () => {
      const personality = createMockPersonality({ name: 'TestBot' });
      const context = createMockContext({
        userName: '',
        activePersonaName: '',
        discordUsername: 'someuser',
      });

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockReplacePromptPlaceholders).toHaveBeenCalledWith(
        'AI response',
        'User',
        'TestBot',
        'someuser'
      );
    });

    it('should pass undefined discordUsername when not provided', async () => {
      const personality = createMockPersonality({ name: 'TestBot' });
      const context = createMockContext({
        userName: 'TestUser',
      });

      await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(mockReplacePromptPlaceholders).toHaveBeenCalledWith(
        'AI response',
        'TestUser',
        'TestBot',
        undefined
      );
    });
  });

  describe('user reference resolution in output', () => {
    it('should resolve user references in AI output', async () => {
      // Mock the LLM to return content with shapes.inc format user reference
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'Hello @[alice](user:user-123)! How are you?',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
      });

      // Mock UserReferenceResolver to transform the output
      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'Hello @alice! How are you?',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Hi alice', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // UserReferenceResolver should be called on the cleaned output with correct arguments
      expect(getUserReferenceResolverMock().resolveUserReferences).toHaveBeenCalledWith(
        'Hello @[alice](user:user-123)! How are you?',
        'personality-123'
      );

      // The response should contain the resolved text
      expect(result.content).toBe('Hello @alice! How are you?');
    });

    it('should resolve multiple user references in output', async () => {
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'Hi @[alice](user:user-1) and @[bob](user:user-2)!',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'Hi @alice and @bob!',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Hello both', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.content).toBe('Hi @alice and @bob!');
    });

    it('should store resolved content in LTM', async () => {
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'Message for @[alice](user:user-123)',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'Message for @alice',
        resolvedPersonas: [],
      });

      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.generateResponse(personality, 'Tell alice something', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // LTM should receive the resolved content
      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: expect.any(String),
          aiResponse: 'Message for @alice', // resolved content
          context,
          personaId: 'persona-123',
          thinkingContent: undefined,
        })
      );
    });

    it('should handle output without user references gracefully', async () => {
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'Just a normal response',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
      });

      // UserReferenceResolver returns input unchanged when no references
      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'Just a normal response',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Hello', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(result.content).toBe('Just a normal response');
    });
  });

  describe('error handling', () => {
    it('should propagate errors from memory retrieval', async () => {
      getMemoryRetrieverMock().retrieveRelevantMemories.mockRejectedValue(
        new Error('Memory service unavailable')
      );

      const personality = createMockPersonality();
      const context = createMockContext();

      await expect(
        service.generateResponse(personality, 'Test', context, {
          providerRoutingOptOut: false,
          keyProvenance: 'user',
          effectiveTier: 'paid',
        })
      ).rejects.toThrow('Memory service unavailable');
    });

    it('should propagate errors from attachment processing', async () => {
      mockProcessAttachments.mockRejectedValue(new Error('Vision API error'));

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://example.com/image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          name: 'image.png',
          size: 1024,
        },
      ];
      const context = createMockContext({ attachments });
      const personality = createMockPersonality();

      await expect(
        service.generateResponse(personality, 'Test', context, {
          providerRoutingOptOut: false,
          keyProvenance: 'user',
          effectiveTier: 'paid',
        })
      ).rejects.toThrow('Vision API error');
    });
  });

  describe('inline image descriptions', () => {
    it('should inject image descriptions into matching history entries', async () => {
      const personality = createMockPersonality();

      // Create history with a message that has an image
      const rawHistory = [
        {
          id: 'msg-with-image-123',
          role: 'user' as const,
          content: 'Check out this image!',
          speaker: 'Alice',
          timestamp: new Date().toISOString(),
        },
        {
          id: 'msg-no-image-456',
          role: 'assistant' as const,
          content: 'Nice image!',
          speaker: 'TestBot',
          timestamp: new Date().toISOString(),
        },
      ];

      // Create preprocessed attachments with sourceDiscordMessageId matching history
      const preprocessedAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'A beautiful sunset over the ocean',
          originalUrl: 'https://example.com/sunset.png',
          metadata: {
            url: 'https://example.com/sunset.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            name: 'sunset.png',
            size: 2048,
            sourceDiscordMessageId: 'msg-with-image-123',
          },
        },
      ];

      const context = createMockContext({
        rawConversationHistory: rawHistory,
        preprocessedExtendedContextAttachments: preprocessedAttachments,
      });

      await service.generateResponse(personality, 'What do you see?', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Verify that the history entry was mutated to include imageDescriptions
      // The service mutates the history objects to add messageMetadata
      const historyWithMetadata = rawHistory as unknown as Array<{
        messageMetadata?: { imageDescriptions?: unknown[] };
      }>;
      expect(historyWithMetadata[0].messageMetadata).toBeDefined();
      expect(historyWithMetadata[0].messageMetadata?.imageDescriptions).toEqual([
        { filename: 'sunset.png', description: 'A beautiful sunset over the ocean' },
      ]);
      // The second message should not have imageDescriptions
      expect(historyWithMetadata[1].messageMetadata).toBeUndefined();
    });

    it('should handle multiple images on the same message', async () => {
      const personality = createMockPersonality();

      const rawHistory = [
        {
          id: 'msg-multi-images',
          role: 'user' as const,
          content: 'Here are some photos from my trip!',
          speaker: 'Bob',
          timestamp: new Date().toISOString(),
        },
      ];

      const preprocessedAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'Mountain landscape with snow',
          originalUrl: 'https://example.com/mountain.png',
          metadata: {
            url: 'https://example.com/mountain.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            name: 'mountain.png',
            size: 3000,
            sourceDiscordMessageId: 'msg-multi-images',
          },
        },
        {
          type: AttachmentType.Image,
          description: 'Beach with palm trees',
          originalUrl: 'https://example.com/beach.png',
          metadata: {
            url: 'https://example.com/beach.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            name: 'beach.png',
            size: 2500,
            sourceDiscordMessageId: 'msg-multi-images',
          },
        },
      ];

      const context = createMockContext({
        rawConversationHistory: rawHistory,
        preprocessedExtendedContextAttachments: preprocessedAttachments,
      });

      await service.generateResponse(personality, 'Describe the photos', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(
        (rawHistory[0] as { messageMetadata?: { imageDescriptions?: unknown[] } }).messageMetadata
          ?.imageDescriptions
      ).toHaveLength(2);
      expect(
        (rawHistory[0] as { messageMetadata?: { imageDescriptions?: unknown[] } }).messageMetadata
          ?.imageDescriptions
      ).toEqual([
        { filename: 'mountain.png', description: 'Mountain landscape with snow' },
        { filename: 'beach.png', description: 'Beach with palm trees' },
      ]);
    });

    it('should skip images without sourceDiscordMessageId', async () => {
      const personality = createMockPersonality();

      const rawHistory = [
        {
          id: 'msg-123',
          role: 'user' as const,
          content: 'Some message',
          speaker: 'Charlie',
          timestamp: new Date().toISOString(),
        },
      ];

      // Attachment without sourceDiscordMessageId
      const preprocessedAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'An orphan image',
          originalUrl: 'https://example.com/orphan.png',
          metadata: {
            url: 'https://example.com/orphan.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            name: 'orphan.png',
            size: 1000,
            // No sourceDiscordMessageId
          },
        },
      ];

      const context = createMockContext({
        rawConversationHistory: rawHistory,
        preprocessedExtendedContextAttachments: preprocessedAttachments,
      });

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // No injection should happen
      expect((rawHistory[0] as { messageMetadata?: unknown }).messageMetadata).toBeUndefined();
    });

    it('should handle empty preprocessedExtendedContextAttachments', async () => {
      const personality = createMockPersonality();

      const rawHistory = [
        {
          id: 'msg-123',
          role: 'user' as const,
          content: 'No images here',
          speaker: 'Dave',
          timestamp: new Date().toISOString(),
        },
      ];

      const context = createMockContext({
        rawConversationHistory: rawHistory,
        preprocessedExtendedContextAttachments: [],
      });

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Should complete without errors
      expect((rawHistory[0] as { messageMetadata?: unknown }).messageMetadata).toBeUndefined();
    });

    it('should handle undefined preprocessedExtendedContextAttachments', async () => {
      const personality = createMockPersonality();

      const rawHistory = [
        {
          id: 'msg-123',
          role: 'user' as const,
          content: 'No extended context',
          speaker: 'Eve',
          timestamp: new Date().toISOString(),
        },
      ];

      const context = createMockContext({
        rawConversationHistory: rawHistory,
        // preprocessedExtendedContextAttachments is undefined
      });

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Should complete without errors
      expect((rawHistory[0] as { messageMetadata?: unknown }).messageMetadata).toBeUndefined();
    });

    it('should use default filename when attachment name is undefined', async () => {
      const personality = createMockPersonality();

      const rawHistory = [
        {
          id: 'msg-unnamed',
          role: 'user' as const,
          content: 'Image with no name',
          speaker: 'Frank',
          timestamp: new Date().toISOString(),
        },
      ];

      const preprocessedAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'A mystery image',
          originalUrl: 'https://example.com/unnamed.png',
          metadata: {
            url: 'https://example.com/unnamed.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            // name is undefined
            size: 500,
            sourceDiscordMessageId: 'msg-unnamed',
          },
        },
      ];

      const context = createMockContext({
        rawConversationHistory: rawHistory,
        preprocessedExtendedContextAttachments: preprocessedAttachments,
      });

      await service.generateResponse(personality, 'Test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      expect(
        (rawHistory[0] as { messageMetadata?: { imageDescriptions?: unknown[] } }).messageMetadata
          ?.imageDescriptions
      ).toEqual([{ filename: 'image', description: 'A mystery image' }]);
    });
  });

  describe('API-level reasoning extraction', () => {
    it('should extract reasoning from additional_kwargs.reasoning (DeepSeek R1 format)', async () => {
      // Mock the LLM to return content with reasoning in additional_kwargs
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'The answer is 42.',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        additional_kwargs: {
          reasoning: 'Let me think about this carefully. First, I need to consider...',
        },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'The answer is 42.',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(
        personality,
        'What is the meaning of life?',
        context,
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      // The thinkingContent should contain the extracted reasoning
      expect(result.thinkingContent).toBe(
        'Let me think about this carefully. First, I need to consider...'
      );
      // The visible content should not contain the reasoning
      expect(result.content).toBe('The answer is 42.');
    });

    it('should extract reasoning from response_metadata.reasoning_details as fallback', async () => {
      // Mock the LLM to return reasoning_details instead of additional_kwargs.reasoning
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'The result is correct.',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        response_metadata: {
          reasoning_details: [
            { type: 'thinking', text: 'First step of reasoning.' },
            { type: 'thinking', summary: 'Second step summary.' },
          ],
        },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'The result is correct.',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Verify this', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // The thinkingContent should contain the extracted reasoning from reasoning_details
      // Multiple reasoning items are separated by \n\n---\n\n
      expect(result.thinkingContent).toBe(
        'First step of reasoning.\n\n---\n\nSecond step summary.'
      );
    });

    it('should merge API reasoning with inline thinking tags', async () => {
      // Mock the LLM to return both API reasoning and inline thinking
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: '<think>Inline thinking here</think>The final answer.',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        additional_kwargs: {
          reasoning: 'API-level reasoning content',
        },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'The final answer.',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Combine thinking', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Both API reasoning and inline thinking should be present
      expect(result.thinkingContent).toContain('API-level reasoning content');
      expect(result.thinkingContent).toContain('Inline thinking here');
    });

    it('should prefer additional_kwargs.reasoning over reasoning_details', async () => {
      // Mock with both additional_kwargs.reasoning and reasoning_details
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'Final answer.',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        additional_kwargs: {
          reasoning: 'Primary reasoning from additional_kwargs',
        },
        response_metadata: {
          reasoning_details: [{ type: 'thinking', text: 'Fallback reasoning from details' }],
        },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'Final answer.',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Priority test', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Should use additional_kwargs.reasoning (primary), not reasoning_details (fallback)
      expect(result.thinkingContent).toBe('Primary reasoning from additional_kwargs');
      expect(result.thinkingContent).not.toContain('Fallback reasoning');
    });

    it('should keep API-level reasoning out of the visible content', async () => {
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'Response without thinking.',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        additional_kwargs: {
          reasoning: 'This reasoning should not be shown',
        },
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: 'Response without thinking.',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Hide thinking', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // The reasoning is extracted into metadata, never merged into the reply
      expect(result.content).toBe('Response without thinking.');
      expect(result.thinkingContent).toBe('This reasoning should not be shown');
    });

    it('should return empty content when model only produces thinking (triggers EMPTY_RESPONSE handling)', async () => {
      // Some models like Kimi K2.5 produce only thinking content without visible response.
      // Instead of leaking thinking content to users, we return empty content.
      // GenerationStep then handles this as EMPTY_RESPONSE error.
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: '<reasoning>Internal reasoning that should not be shown to user.</reasoning>',
        usage_metadata: { input_tokens: 100, output_tokens: 50 },
        additional_kwargs: {},
        response_metadata: {},
      });

      getUserReferenceResolverMock().resolveUserReferences.mockResolvedValue({
        processedText: '',
        resolvedPersonas: [],
      });

      const personality = createMockPersonality();
      const context = createMockContext();

      const result = await service.generateResponse(personality, 'Test message', context, {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // Content should be empty - the thinking should NOT be used as visible response
      expect(result.content).toBe('');
      // Thinking content should be preserved (not leaked as response)
      expect(result.thinkingContent).toBe('Internal reasoning that should not be shown to user.');
    });
  });

  describe('extraction-trigger DI seam', () => {
    it('forwards extractionTrigger through to LongTermMemoryService (3rd ctor arg)', () => {
      const sentinelTrigger = { recordEpisode: vi.fn() };
      // Constructed purely for the ctor side effect (the mock records its args).
      void new ConversationalRAGService(
        mockPrisma,
        undefined,
        undefined,
        undefined,
        sentinelTrigger as never
      );

      // The mocked LongTermMemoryService records its constructor args — the
      // seam this pins is "the 5th RAG-service param lands as LTM's 3rd arg."
      expect(getLongTermMemoryServiceMock().constructorArgs[2]).toBe(sentinelTrigger);
    });
  });

  describe('cache observability on the Generated response log line', () => {
    const ENTRY_OLD = '<message from="Vee" role="user" t="2026-08-01 (Sat) 10:00">first</message>';
    const ENTRY_NEW =
      '<message from="Ada" role="assistant" t="2026-08-01 (Sat) 10:01">second</message>';

    /** The 'Generated response' log object, or undefined if it never fired. */
    function generatedResponseLog(): Record<string, unknown> | undefined {
      const call = (mockLogger.info as ReturnType<typeof vi.fn>).mock.calls.find(
        args => args[1] === 'Generated response'
      );
      return call?.[0] as Record<string, unknown> | undefined;
    }

    function primeBudget(serializedHistory: string): void {
      getContextWindowManagerMock().selectAndSerializeHistory.mockReturnValue({
        serializedHistory,
        historyTokensUsed: 50,
        messagesIncluded: 2,
        messagesDropped: 0,
        crossChannelMessagesIncluded: 0,
        selectedEntries: [],
      });
      getPromptBuilderMock().buildSystemMessage.mockReturnValue({
        message: new SystemMessage(`<platform/>\n\n<chat_log>\n${serializedHistory}\n</chat_log>`),
        sections: [
          { id: 'platform_constraints', tier: 'S0', chars: 11, offset: 0 },
          {
            id: 'chat_log',
            tier: 'H',
            chars: `<chat_log>\n${serializedHistory}\n</chat_log>`.length,
            offset: 13,
          },
        ],
      });
    }

    it('logs the hashes, the channel gap, and the hit ratio', async () => {
      primeBudget(`${ENTRY_OLD}\n${ENTRY_NEW}`);
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: 'AI response',
        usage_metadata: {
          input_tokens: 1000,
          output_tokens: 20,
          total_tokens: 1020,
          input_token_details: { cache_read: 250 },
        },
      });
      // Timestamps are anchored to the wall clock rather than fake timers: the
      // gap is an hour, so the handful of ms the call takes cannot move the
      // rounded second count out of the asserted band.
      const newest = new Date(Date.now() - 3_600_000).toISOString();
      const older = new Date(Date.now() - 7_200_000).toISOString();

      await service.generateResponse(
        createMockPersonality(),
        'Test message',
        createMockContext({
          rawConversationHistory: [
            { role: 'user', content: 'first', createdAt: older },
            { role: 'assistant', content: 'second', createdAt: newest },
          ],
        }),
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      const logged = generatedResponseLog();
      expect(logged).toBeDefined();
      expect(logged?.secondsSinceLastChannelGeneration).toBeGreaterThanOrEqual(3600);
      expect(logged?.secondsSinceLastChannelGeneration).toBeLessThan(3610);
      expect(logged?.cacheHitRatio).toBe(0.25);
      expect(logged?.promptHashSystemCore).toMatch(/^[0-9a-f]{12}$/);
      expect(logged?.promptHashHistoryStable).toMatch(/^[0-9a-f]{12}$/);
      expect(logged?.promptHashFull).toMatch(/^[0-9a-f]{12}$/);
      // The pre-existing prod-grepped fields must survive untouched.
      expect(logged?.promptTokens).toBe(1000);
      expect(logged?.cachedPromptTokens).toBe(250);
    });

    it('hashes the SHIPPED serializedHistory minus its newest entry', async () => {
      primeBudget(`${ENTRY_OLD}\n${ENTRY_NEW}`);

      await service.generateResponse(createMockPersonality(), 'Test message', createMockContext(), {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      const logged = generatedResponseLog();
      expect(logged?.promptHashHistoryStable).toBe(promptHash(`${ENTRY_OLD}\n`));
      expect(logged?.promptHashHistoryStable).not.toBe(promptHash(`${ENTRY_OLD}\n${ENTRY_NEW}`));
    });

    it('omits the gap and the ratio when history and usage carry neither', async () => {
      primeBudget(`${ENTRY_OLD}\n${ENTRY_NEW}`);

      await service.generateResponse(
        createMockPersonality(),
        'Test message',
        createMockContext({ rawConversationHistory: [] }),
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      const logged = generatedResponseLog();
      expect(logged).toBeDefined();
      expect(logged).not.toHaveProperty('secondsSinceLastChannelGeneration');
      expect(logged).not.toHaveProperty('cacheHitRatio');
    });

    it('sets promptCacheGate true when the personality model is anthropic-family', async () => {
      // The gate reads the personality's requested model, not getModel's wire
      // id: the default getModel mock returns 'test-model', so a gate fed the
      // wire name would read false here.
      primeBudget(`${ENTRY_OLD}\n${ENTRY_NEW}`);

      await service.generateResponse(
        createMockPersonality({ model: 'anthropic/claude-sonnet-4' }),
        'Test message',
        createMockContext(),
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      expect(generatedResponseLog()?.promptCacheGate).toBe(true);
    });

    it('sets promptCacheGate false when the resolved model is not anthropic-family', async () => {
      primeBudget(`${ENTRY_OLD}\n${ENTRY_NEW}`);

      await service.generateResponse(createMockPersonality(), 'Test message', createMockContext(), {
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
      });

      // The mock's default model is 'test-model' — outside the anthropic/ family.
      expect(generatedResponseLog()?.promptCacheGate).toBe(false);
    });

    it('sets promptCacheGate false on zai-coding even for an anthropic-family id', async () => {
      primeBudget(`${ENTRY_OLD}\n${ENTRY_NEW}`);

      await service.generateResponse(
        createMockPersonality({
          provider: AIProvider.ZaiCoding,
          model: 'anthropic/claude-sonnet-4',
        }),
        'Test message',
        createMockContext(),
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      expect(generatedResponseLog()?.promptCacheGate).toBe(false);
    });
  });

  describe('reply link bracketing', () => {
    it('passes the same bracketed text to returned content, immediate storeInteraction, and deferredMemoryData', async () => {
      getMemoryRetrieverMock().resolvePersonaForMemory.mockResolvedValue({
        personaId: 'persona-123',
        freshModeEnabled: false,
      });
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content:
          'See https://given-msg.example, https://given-card.example, and https://unseen.example',
      });

      const personality = createMockPersonality({
        characterInfo: 'My home is https://given-card.example',
      });
      const context = createMockContext();
      const expected =
        'See https://given-msg.example, https://given-card.example, and <https://unseen.example>';

      const immediateResult = await service.generateResponse(
        personality,
        'Look at https://given-msg.example',
        context,
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      expect(immediateResult.content).toBe(expected);
      expect(getLongTermMemoryServiceMock().storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({ aiResponse: expected })
      );

      const deferredResult = await service.generateResponse(
        personality,
        'Look at https://given-msg.example',
        context,
        {
          keyProvenance: 'user',
          effectiveTier: 'paid',
          providerRoutingOptOut: false,
          skipMemoryStorage: true,
        }
      );

      expect(deferredResult.content).toBe(expected);
      expect(deferredResult.deferredMemoryData?.responseContent).toBe(expected);
    });

    it('brackets links that appear only in history, a retrieved memory, a referenced message, or systemPrompt', async () => {
      const historyUrl = 'https://history-only.example';
      const memoryUrl = 'https://memory-only.example';
      const refUrl = 'https://referenced-only.example';
      const sysPromptUrl = 'https://sysprompt-only.example';

      getMemoryRetrieverMock().retrieveRelevantMemories.mockResolvedValue({
        memories: [
          {
            pageContent: `Remembered ${memoryUrl}`,
            metadata: { id: 'mem-1', score: 0.9 },
          } satisfies MemoryDocument,
        ],
        freshModeEnabled: false,
      });
      getLLMInvokerMock().invokeWithRetry.mockResolvedValue({
        content: `Links: ${historyUrl} ${memoryUrl} ${refUrl} ${sysPromptUrl}`,
      });

      const personality = createMockPersonality({
        systemPrompt: `Shared rules mention ${sysPromptUrl}`,
      });
      const context = createMockContext({
        rawConversationHistory: [{ role: 'user', content: `Earlier: ${historyUrl}` }],
        referencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: 'ref-1',
            discordUserId: 'user-2',
            authorUsername: 'other',
            authorDisplayName: 'Other',
            content: `Quoted ${refUrl}`,
            embeds: '',
            timestamp: '2026-08-01T10:00:00.000Z',
            locationContext: '',
          },
        ],
      });

      const result = await service.generateResponse(
        personality,
        {
          content: 'Tell me about those links',
          referencedMessage: { author: 'Other', content: `Quoted ${refUrl}` },
        },
        context,
        { keyProvenance: 'user', effectiveTier: 'paid', providerRoutingOptOut: false }
      );

      expect(result.content).toBe(
        `Links: <${historyUrl}> <${memoryUrl}> <${refUrl}> <${sysPromptUrl}>`
      );
    });
  });
});
