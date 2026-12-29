/**
 * GenerationStep Unit Tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import { AttachmentType } from '@tzurot/common-types/constants/media';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { JobType } from '@tzurot/common-types/constants/queue';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { llmGenerationResultSchema } from '@tzurot/common-types/types/schemas/generation';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { LlmConfigResolver } from '@tzurot/config-resolver';
import { GenerationStep } from './GenerationStep.js';
import { type QuotaFallbackDeps } from './quotaFallbackRunner.js';
import { persistSuccessDiagnostic } from './successDiagnostic.js';
import type { GenerationContext, ResolvedConfig, ResolvedAuth, PreparedContext } from '../types.js';
import type { ConversationalRAGService } from '../../../../services/ConversationalRAGService.js';
import type { RAGResponse } from '../../../../services/ConversationalRAGTypes.js';
import { type FreeTierRequestQuota } from '../../../../services/FreeTierRequestQuota.js';
import { type AttemptedRoute } from '../../../../services/quotaFallback.js';
import { RetryError } from '../../../../utils/retry.js';

/** Mock free-tier quota; `allowed` drives whether the guest request proceeds. */
function mockQuota(allowed = true): FreeTierRequestQuota {
  return {
    tryConsume: vi.fn().mockResolvedValue({
      allowed,
      reason: allowed ? 'ok' : 'user',
      windowCap: 30,
      activeUsers: 0,
      userCount: 0,
      globalCount: 0,
    }),
  } as unknown as FreeTierRequestQuota;
}

// Captures the `opts` object GenerationStep hands to the quota-fallback
// wrapper, so the auth -> attemptOpts hop can be asserted. Delegates to the
// REAL implementation, so no other test in this file changes behaviour — the
// spy observes, it does not stub.
const {
  quotaFallbackOptsSpy,
  quotaFallbackAttemptedRoutesSpy,
  quotaFallbackUserIdSpy,
  quotaFallbackResultTransform,
} = vi.hoisted(() => ({
  quotaFallbackOptsSpy: vi.fn(),
  // Captures the routes the primary already ran, as handed to the reactive tier.
  quotaFallbackAttemptedRoutesSpy: vi.fn(),
  // Captures the identity the reactive tier bills and keys on.
  quotaFallbackUserIdSpy: vi.fn(),
  // Per-test hook to reshape the runner's RESULT (e.g. simulate a mid-turn
  // credential swap by injecting effectiveIsGuestMode) without stubbing the
  // runner itself — set `.fn`, reset in afterEach.
  quotaFallbackResultTransform: { fn: null as null | ((result: unknown) => unknown) },
}));

vi.mock('./quotaFallbackRunner.js', async () => {
  const actual = await vi.importActual<typeof import('./quotaFallbackRunner.js')>(
    './quotaFallbackRunner.js'
  );
  return {
    ...actual,
    runWithQuotaFallback: async (options: Parameters<typeof actual.runWithQuotaFallback>[0]) => {
      quotaFallbackOptsSpy(options.opts);
      quotaFallbackAttemptedRoutesSpy(options.attemptedRoutes);
      quotaFallbackUserIdSpy(options.userId);
      const result = await actual.runWithQuotaFallback(options);
      return quotaFallbackResultTransform.fn === null
        ? result
        : quotaFallbackResultTransform.fn(result);
    },
  };
});

// Mock common-types logger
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

// The bot owner (`owner-discord-id`) bypasses the guest free-tier meter.
vi.mock('@tzurot/common-types/utils/ownerMiddleware', () => ({
  isBotOwner: (id: string) => id === 'owner-discord-id',
}));

const TEST_PERSONALITY: LoadedPersonality = {
  id: 'personality-123',
  name: 'TestBot',
  displayName: 'Test Bot',
  slug: 'testbot',
  ownerId: 'owner-uuid-test',
  systemPrompt: 'You are a helpful assistant.',
  model: 'anthropic/claude-sonnet-4',
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 2000,
  contextWindowTokens: 8192,
  characterInfo: 'A helpful test personality',
  personalityTraits: 'Helpful, friendly',
  voiceEnabled: false,
  errorMessage: 'Sorry, something went wrong.',
};

function createValidJobData(): LLMGenerationJobData {
  return {
    requestId: 'test-req-001',
    jobType: JobType.LLMGeneration,
    personality: TEST_PERSONALITY,
    message: 'Hello, how are you?',
    context: {
      kind: 'envelope',
      userId: 'user-456',
      userName: 'TestUser',
      channelId: 'channel-789',
    },
    responseDestination: {
      type: 'discord',
      channelId: 'channel-789',
    },
  };
}

function createMockJob(data: Partial<LLMGenerationJobData> = {}): Job<LLMGenerationJobData> {
  return {
    id: 'job-123',
    data: { ...createValidJobData(), ...data } as LLMGenerationJobData,
  } as Job<LLMGenerationJobData>;
}

function createMockRAGService(): ConversationalRAGService {
  return {
    generateResponse: vi.fn(),
    storeDeferredMemory: vi.fn().mockResolvedValue(null),
  } as unknown as ConversationalRAGService;
}

// Returns a user record for diagnostic discordId existence checks while
// preserving null for internal-id owner lookups (personalityOwnerDiscordId: null).
function mockUserFindUniqueForDiagnostic(): ReturnType<typeof vi.fn> {
  return vi.fn((args?: { where?: { discordId?: string } }) =>
    Promise.resolve(args?.where?.discordId !== undefined ? { id: 'user-internal-1' } : null)
  );
}

// Injected into GenerationStep; covers the two methods the diagnostic path
// touches (owner lookup + fire-and-forget log write) so process() runs without
// a real database.
function createMockPrisma(): PrismaClient {
  return {
    user: { findUnique: mockUserFindUniqueForDiagnostic() },
    llmDiagnosticLog: { create: vi.fn().mockResolvedValue(undefined) },
    presetChangeNotice: { findMany: vi.fn().mockResolvedValue([]) },
  } as unknown as PrismaClient;
}

describe('GenerationStep', () => {
  let step: GenerationStep;
  let mockRAGService: ConversationalRAGService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRAGService = createMockRAGService();
    step = new GenerationStep(mockRAGService, createMockPrisma());
  });

  it('should have correct name', () => {
    expect(step.name).toBe('Generation');
  });

  describe('process', () => {
    const baseConfig: ResolvedConfig = {
      effectivePersonality: TEST_PERSONALITY,
      configSource: 'personality',
    };

    const baseAuth: ResolvedAuth = {
      apiKey: 'sk-test-key',
      provider: AIProvider.OpenRouter,
      isGuestMode: false,
      providerRoutingOptOut: false,
      keyProvenance: 'user',
      effectiveTier: 'paid',
      audioProviderKeys: new Map(),
    };

    const basePreparedContext: PreparedContext = {
      rawConversationHistory: [],
      participants: [],
    };

    it('should throw error if config is missing', async () => {
      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        auth: baseAuth,
        preparedContext: basePreparedContext,
        // No config
      };

      await expect(step.process(context)).rejects.toThrow(
        'ConfigStep must run before GenerationStep'
      );
    });

    it('should throw error if auth is missing', async () => {
      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        preparedContext: basePreparedContext,
        // No auth
      };

      await expect(step.process(context)).rejects.toThrow(
        'AuthStep must run before GenerationStep'
      );
    });

    it('should throw error if preparedContext is missing', async () => {
      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        // No preparedContext
      };

      await expect(step.process(context)).rejects.toThrow(
        'ContextStep must run before GenerationStep'
      );
    });

    it('should generate response successfully', async () => {
      const ragResponse: RAGResponse = {
        content: 'Hello! I am doing well, thank you for asking.',
        retrievedMemories: 5,
        tokensIn: 100,
        tokensOut: 50,
        modelUsed: 'anthropic/claude-sonnet-4',
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result).toBeDefined();
      expect(result.result?.success).toBe(true);
      expect(result.result?.content).toBe('Hello! I am doing well, thank you for asking.');
      expect(result.result?.metadata?.retrievedMemories).toBe(5);
      expect(result.result?.metadata?.tokensIn).toBe(100);
      expect(result.result?.metadata?.tokensOut).toBe(50);
      expect(result.result?.metadata?.modelUsed).toBe('anthropic/claude-sonnet-4');
    });

    // The RAG response and the result metadata are separate shapes, so this
    // forward is a seam: nothing else asserts that a routed model id reaches
    // the payload bot-client reads. Absence must survive as absence — the
    // footer's routing arm treats undefined as "no routing happened".
    it('forwards routedModel from the RAG response into the result metadata', async () => {
      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
        content: 'ok',
        modelUsed: 'openrouter/auto',
        routedModel: 'ROUTED_MODEL_SENTINEL',
      });
      const routed = await step.process(context);
      expect(routed.result?.metadata?.routedModel).toBe('ROUTED_MODEL_SENTINEL');

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
        content: 'ok',
        modelUsed: 'anthropic/claude-sonnet-4',
      });
      const unrouted = await step.process(context);
      expect(unrouted.result?.metadata?.routedModel).toBeUndefined();
    });

    it('forwards cacheReadTokens and cacheWriteTokens from the RAG response into the result metadata', async () => {
      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
        content: 'ok',
        modelUsed: 'anthropic/claude-sonnet-4',
        cacheReadTokens: 12,
        cacheWriteTokens: 4217,
      });

      const result = await step.process(context);

      expect(result.result?.metadata).toMatchObject({
        cacheReadTokens: 12,
        cacheWriteTokens: 4217,
      });
    });

    // The llmDeadline test fakes timers inside its body; this restores them even
    // when one of its assertions fails, so fake timers never leak into siblings.
    afterEach(() => {
      vi.useRealTimers();
    });

    it('stamps llmDeadline once at entry and threads it through the generation opts', async () => {
      // Fake clock freezes Date.now, so the entry stamp is exactly
      // now + LLM_JOB_BUDGET (asserted through the constant, never a literal).
      vi.useFakeTimers();
      const now = new Date('2026-01-01T00:00:00Z').getTime();
      vi.setSystemTime(now);

      const ragResponse: RAGResponse = {
        content: 'ok',
        retrievedMemories: 0,
        tokensIn: 1,
        tokensOut: 1,
        modelUsed: 'anthropic/claude-sonnet-4',
      };
      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: now,
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      await step.process(context);

      // Stamped on the context itself for every fallback layer to read…
      expect(context.llmDeadline).toBe(now + TIMEOUTS.LLM_JOB_BUDGET);
      // …and threaded into the opts the generation chain receives.
      const firstCallOpts = vi.mocked(mockRAGService.generateResponse).mock.calls[0]?.[3] as
        { llmDeadline?: number } | undefined;
      expect(firstCallOpts?.llmDeadline).toBe(now + TIMEOUTS.LLM_JOB_BUDGET);
    });

    it('forwards auth.providerRoutingOptOut into the attempt opts the RAG service receives', async () => {
      vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
        content: 'ok',
        retrievedMemories: 0,
        tokensIn: 1,
        tokensOut: 1,
        modelUsed: 'anthropic/claude-sonnet-4',
      });

      await step.process({
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: { ...baseAuth, providerRoutingOptOut: true },
        preparedContext: basePreparedContext,
      });

      expect(mockRAGService.generateResponse).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ providerRoutingOptOut: true, keyProvenance: 'user' })
      );
    });

    describe('free-tier quota (guest pre-flight, site 1)', () => {
      const ragResponse: RAGResponse = {
        content: 'ok',
        retrievedMemories: 0,
        tokensIn: 1,
        tokensOut: 1,
        modelUsed: 'free/model',
      };
      const guestAuth: ResolvedAuth = {
        ...baseAuth,
        isGuestMode: true,
        keyProvenance: 'system',
        effectiveTier: 'free',
      };

      it('meters a guest request (userId, requestId) and proceeds when allowed', async () => {
        const quota = mockQuota(true);
        const guestStep = new GenerationStep(
          mockRAGService,
          createMockPrisma(),
          undefined,
          undefined,
          { freeTierQuota: quota }
        );
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        await guestStep.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: guestAuth,
          preparedContext: basePreparedContext,
        });

        // Assert the args crossing the meter seam — not just that generation ran.
        expect(quota.tryConsume).toHaveBeenCalledWith('user-456', 'test-req-001');
        expect(mockRAGService.generateResponse).toHaveBeenCalled();
      });

      it("meters and retargets a reroll as the payer, not the turn's author", async () => {
        const quota = mockQuota(true);
        const guestStep = new GenerationStep(
          mockRAGService,
          createMockPrisma(),
          undefined,
          undefined,
          { freeTierQuota: quota }
        );
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);
        const data = createValidJobData();
        data.context.reroll = {
          rowId: 'row-1',
          attemptId: 'attempt-1',
          payerUserId: 'operator-999',
        };

        await guestStep.process({
          job: createMockJob(data),
          startTime: Date.now(),
          config: baseConfig,
          auth: guestAuth,
          preparedContext: basePreparedContext,
        });

        expect(quota.tryConsume).toHaveBeenCalledWith('operator-999', 'test-req-001');
        expect(quotaFallbackUserIdSpy).toHaveBeenCalledWith('operator-999');
      });

      it('short-circuits an over-quota guest with a FREE_TIER_QUOTA failure (no generation)', async () => {
        const quota = mockQuota(false);
        const guestStep = new GenerationStep(
          mockRAGService,
          createMockPrisma(),
          undefined,
          undefined,
          { freeTierQuota: quota }
        );

        const result = await guestStep.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: guestAuth,
          preparedContext: basePreparedContext,
        });

        expect(quota.tryConsume).toHaveBeenCalled();
        // The key never gets spent — generation is skipped entirely.
        expect(mockRAGService.generateResponse).not.toHaveBeenCalled();
        expect(result.result?.success).toBe(false);
        expect(result.result?.errorInfo?.category).toBe(ApiErrorCategory.FREE_TIER_QUOTA);
      });

      it('does NOT meter the bot owner even as a guest (owner bypass)', async () => {
        const quota = mockQuota(true);
        const ownerStep = new GenerationStep(
          mockRAGService,
          createMockPrisma(),
          undefined,
          undefined,
          { freeTierQuota: quota }
        );
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        await ownerStep.process({
          job: createMockJob({
            context: {
              kind: 'envelope',
              userId: 'owner-discord-id',
              userName: 'Owner',
              channelId: 'channel-789',
            },
          }),
          startTime: Date.now(),
          config: baseConfig,
          auth: guestAuth, // guest, but the owner is exempt
          preparedContext: basePreparedContext,
        });

        expect(quota.tryConsume).not.toHaveBeenCalled();
      });

      it('does NOT meter a BYOK (non-guest) request', async () => {
        const quota = mockQuota(true);
        const byokStep = new GenerationStep(
          mockRAGService,
          createMockPrisma(),
          undefined,
          undefined,
          { freeTierQuota: quota }
        );
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        await byokStep.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth, // isGuestMode: false
          preparedContext: basePreparedContext,
        });

        expect(quota.tryConsume).not.toHaveBeenCalled();
      });

      it('meters a no-key non-guest route (keyProvenance: none, effectiveTier: free, isGuestMode: false) against free-tier quota', async () => {
        const quota = mockQuota(false);
        const freeStep = new GenerationStep(
          mockRAGService,
          createMockPrisma(),
          undefined,
          undefined,
          { freeTierQuota: quota }
        );
        const noKeyNonGuestAuth: ResolvedAuth = {
          ...baseAuth,
          apiKey: undefined,
          isGuestMode: false,
          keyProvenance: 'none',
          effectiveTier: 'free',
        };

        const result = await freeStep.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: noKeyNonGuestAuth,
          preparedContext: basePreparedContext,
        });

        expect(quota.tryConsume).toHaveBeenCalledWith('user-456', 'test-req-001');
        expect(mockRAGService.generateResponse).not.toHaveBeenCalled();
        expect(result.result?.success).toBe(false);
        expect(result.result?.errorInfo?.category).toBe(ApiErrorCategory.FREE_TIER_QUOTA);
      });
    });

    it('should include processing time in metadata', async () => {
      const ragResponse: RAGResponse = {
        content: 'Response',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const startTime = Date.now() - 100; // Started 100ms ago

      const context: GenerationContext = {
        job: createMockJob(),
        startTime,
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result?.metadata?.processingTimeMs).toBeGreaterThanOrEqual(100);
    });

    it('should include configSource and guest mode in metadata', async () => {
      const ragResponse: RAGResponse = {
        content: 'Response',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: {
          effectivePersonality: TEST_PERSONALITY,
          configSource: 'user-personality',
        },
        auth: {
          apiKey: undefined,
          provider: AIProvider.OpenRouter,
          isGuestMode: true,
          providerRoutingOptOut: false,
          keyProvenance: 'none',
          effectiveTier: 'free',
          audioProviderKeys: new Map(),
        },
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result?.metadata?.configSource).toBe('user-personality');
      expect(result.result?.metadata?.isGuestMode).toBe(true);
    });

    it('reports the EFFECTIVE guest mode when a mid-turn credential swap changed it', async () => {
      // A credit-exhausted BYOK request retargeted onto the system key runs
      // with guest semantics; the runner reports that as effectiveIsGuestMode.
      // The metadata (and so the usage row's byok column) must follow the key
      // that actually served the request, not the pre-retarget auth.
      const ragResponse: RAGResponse = {
        content: 'Response',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
      };
      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);
      quotaFallbackResultTransform.fn = result => ({
        ...(result as Record<string, unknown>),
        effectiveIsGuestMode: true,
      });

      try {
        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth, // isGuestMode: false — the stale pre-swap value
          preparedContext: basePreparedContext,
        });

        expect(result.result?.metadata?.isGuestMode).toBe(true);
      } finally {
        quotaFallbackResultTransform.fn = null;
      }
    });

    describe('fallbackFromProvider (served-swap provider divergence)', () => {
      const swapResponse: RAGResponse = {
        content: 'Response',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
      };

      it('reports the configured provider when a swap served the response', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(swapResponse);
        quotaFallbackResultTransform.fn = result => ({
          ...(result as Record<string, unknown>),
          effectiveProviderUsed: AIProvider.OpenRouter,
        });

        try {
          const result = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: { ...baseAuth, provider: AIProvider.ZaiCoding },
            preparedContext: basePreparedContext,
          });

          expect(result.result?.metadata?.providerUsed).toBe(AIProvider.OpenRouter);
          expect(result.result?.metadata?.fallbackFromProvider).toBe(AIProvider.ZaiCoding);
        } finally {
          quotaFallbackResultTransform.fn = null;
        }
      });

      it('leaves it undefined on the happy path', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(swapResponse);

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: { ...baseAuth, provider: AIProvider.ZaiCoding },
          preparedContext: basePreparedContext,
        });

        expect(result.result?.metadata?.fallbackFromProvider).toBeUndefined();
      });

      it('leaves it undefined when the rescue stayed on the same provider', async () => {
        // A credit-exhausted BYOK request retargeted onto the system key is a
        // credential swap on the SAME platform — no route change to mark.
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(swapResponse);
        quotaFallbackResultTransform.fn = result => ({
          ...(result as Record<string, unknown>),
          effectiveProviderUsed: AIProvider.OpenRouter,
        });

        try {
          const result = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: baseAuth, // already OpenRouter
            preparedContext: basePreparedContext,
          });

          expect(result.result?.metadata?.fallbackFromProvider).toBeUndefined();
        } finally {
          quotaFallbackResultTransform.fn = null;
        }
      });

      it('rides the empty-response error metadata too (the swap still happened)', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: '',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          modelUsed: 'z-ai/glm-5.2',
        });
        quotaFallbackResultTransform.fn = result => ({
          ...(result as Record<string, unknown>),
          effectiveProviderUsed: AIProvider.OpenRouter,
        });

        try {
          const result = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: { ...baseAuth, provider: AIProvider.ZaiCoding },
            preparedContext: basePreparedContext,
          });

          expect(result.result?.success).toBe(false);
          expect(result.result?.metadata?.fallbackFromProvider).toBe(AIProvider.ZaiCoding);
        } finally {
          quotaFallbackResultTransform.fn = null;
        }
      });

      it('records the served provider on the empty-content diagnostic row when a swap served it', async () => {
        const create = vi.fn().mockResolvedValue(undefined);
        const prisma = {
          user: { findUnique: mockUserFindUniqueForDiagnostic() },
          llmDiagnosticLog: { create },
        } as unknown as PrismaClient;
        const localStep = new GenerationStep(mockRAGService, prisma);

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: '',
          retrievedMemories: 0,
          tokensIn: 1,
          tokensOut: 1,
        });
        quotaFallbackResultTransform.fn = result => ({
          ...(result as Record<string, unknown>),
          effectiveProviderUsed: AIProvider.OpenRouter,
        });

        try {
          const result = await localStep.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: { ...baseAuth, provider: AIProvider.ZaiCoding },
            preparedContext: basePreparedContext,
          });

          expect(result.result?.success).toBe(false);
          expect(result.result?.metadata?.providerUsed).toBe(AIProvider.OpenRouter);

          await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
          expect(create).toHaveBeenCalledWith({
            data: expect.objectContaining({ provider: AIProvider.OpenRouter }),
          });
        } finally {
          quotaFallbackResultTransform.fn = null;
        }
      });

      it('stores the job turn mode in the diagnostic payload meta', async () => {
        const create = vi.fn().mockResolvedValue(undefined);
        const prisma = {
          user: { findUnique: mockUserFindUniqueForDiagnostic() },
          llmDiagnosticLog: { create },
        } as unknown as PrismaClient;
        const localStep = new GenerationStep(mockRAGService, prisma);
        const turnMode = { usesPast: true, leavesTrace: false, knowsYou: false };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: '',
          retrievedMemories: 0,
          tokensIn: 1,
          tokensOut: 1,
        });

        await localStep.process({
          job: createMockJob({ context: { ...createValidJobData().context, turnMode } }),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
        expect(create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            data: expect.objectContaining({ meta: expect.objectContaining({ turnMode }) }),
          }),
        });
      });

      it('stores a reroll diagnostic under the author userId, not the payer', async () => {
        const create = vi.fn().mockResolvedValue(undefined);
        const prisma = {
          user: { findUnique: mockUserFindUniqueForDiagnostic() },
          llmDiagnosticLog: { create },
        } as unknown as PrismaClient;
        const localStep = new GenerationStep(mockRAGService, prisma);
        const data = createValidJobData();
        data.context.reroll = {
          rowId: 'row-1',
          attemptId: 'attempt-1',
          payerUserId: 'operator-999',
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: '',
          retrievedMemories: 0,
          tokensIn: 1,
          tokensOut: 1,
        });

        await localStep.process({
          job: createMockJob(data),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
        expect(create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            userId: data.context.userId,
            data: expect.objectContaining({
              meta: expect.objectContaining({ userId: data.context.userId }),
            }),
          }),
        });
        expect(data.context.userId).not.toBe('operator-999');
      });
    });

    describe('fallthroughTriggered metadata propagation', () => {
      it('carries fallthroughTriggered into success, empty-response failure, and unhandled-failure metadata when context.auth.fallthroughTriggered is true', async () => {
        const fallthroughAuth = {
          ...baseAuth,
          provider: AIProvider.OpenRouter,
          fallthroughTriggered: true,
        } satisfies ResolvedAuth;

        // 1. Success result
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Answered via OpenRouter fallthrough',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          modelUsed: 'z-ai/glm-4.7',
        });

        const successResult = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: fallthroughAuth,
          preparedContext: basePreparedContext,
        });

        expect(successResult.result?.success).toBe(true);
        expect(successResult.result?.metadata?.fallthroughTriggered).toBe(true);

        // 2. Empty-response failure result
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: '',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          modelUsed: 'z-ai/glm-4.7',
        });

        const emptyFailureResult = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: fallthroughAuth,
          preparedContext: basePreparedContext,
        });

        expect(emptyFailureResult.result?.success).toBe(false);
        expect(emptyFailureResult.result?.metadata?.fallthroughTriggered).toBe(true);

        // 3. Unhandled-failure result (via composeGenerationFailureResult)
        vi.mocked(mockRAGService.generateResponse).mockRejectedValueOnce(
          new Error('OpenRouter 503')
        );

        const unhandledFailureResult = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: fallthroughAuth,
          preparedContext: basePreparedContext,
        });

        expect(unhandledFailureResult.result?.success).toBe(false);
        expect(unhandledFailureResult.result?.metadata?.fallthroughTriggered).toBe(true);
      });

      it('leaves fallthroughTriggered undefined when absent on context.auth', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Normal response',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
        });

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(result.result?.metadata?.fallthroughTriggered).toBeUndefined();
      });

      it('clears fallthroughTriggered on success and empty-response failure when a reactive retarget fires', async () => {
        const fallthroughAuth = {
          ...baseAuth,
          provider: AIProvider.OpenRouter,
          fallthroughTriggered: true,
        } satisfies ResolvedAuth;
        const reactiveSwap = {
          fromModel: 'z-ai/glm-4.7',
          toModel: 'paid/default',
          category: ApiErrorCategory.QUOTA_EXCEEDED,
          mode: 'reactive' as const,
        };

        quotaFallbackResultTransform.fn = result => ({
          ...(result as Record<string, unknown>),
          quotaFallback: reactiveSwap,
        });

        try {
          vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
            content: 'Answered via reactive retarget',
            retrievedMemories: 0,
            tokensIn: 10,
            tokensOut: 5,
            modelUsed: 'paid/default',
          });

          const successResult = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: fallthroughAuth,
            preparedContext: basePreparedContext,
          });

          expect(successResult.result?.success).toBe(true);
          expect(successResult.result?.metadata?.quotaFallback).toEqual(reactiveSwap);
          expect(successResult.result?.metadata?.fallthroughTriggered).toBeUndefined();

          vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
            content: '',
            retrievedMemories: 0,
            tokensIn: 10,
            tokensOut: 5,
            modelUsed: 'paid/default',
          });

          const emptyFailureResult = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: fallthroughAuth,
            preparedContext: basePreparedContext,
          });

          expect(emptyFailureResult.result?.success).toBe(false);
          expect(emptyFailureResult.result?.errorInfo?.category).toBe(
            ApiErrorCategory.EMPTY_RESPONSE
          );
          expect(emptyFailureResult.result?.metadata?.quotaFallback).toEqual(reactiveSwap);
          expect(emptyFailureResult.result?.metadata?.fallthroughTriggered).toBeUndefined();
        } finally {
          quotaFallbackResultTransform.fn = null;
        }
      });

      it('keeps fallthroughTriggered true when auth.quotaFallback is set (guest announce) without a reactive retarget', async () => {
        const guestAnnounce = {
          fromModel: 'z-ai/glm-4.7',
          toModel: 'openrouter/free',
          category: 'guest_mode' as const,
          mode: 'proactive' as const,
        };
        const guestFallthroughAuth = {
          ...baseAuth,
          provider: AIProvider.OpenRouter,
          isGuestMode: true,
          keyProvenance: 'system',
          effectiveTier: 'free',
          fallthroughTriggered: true,
          quotaFallback: guestAnnounce,
        } satisfies ResolvedAuth;

        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Answered on free model after fallthrough',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          modelUsed: 'openrouter/free',
        });

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: guestFallthroughAuth,
          preparedContext: basePreparedContext,
        });

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.quotaFallback).toEqual(guestAnnounce);
        expect(result.result?.metadata?.fallthroughTriggered).toBe(true);
      });
    });

    it('should pass preprocessed attachments to RAG service', async () => {
      const ragResponse: RAGResponse = {
        content: 'Response about the image',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
        attachmentDescriptions: 'Image: A sunset',
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
        preprocessing: {
          processedAttachments: [
            {
              type: AttachmentType.Image,
              description: 'A sunset',
              originalUrl: 'https://example.com/image.png',
              metadata: {
                url: 'https://example.com/image.png',
                name: 'image.png',
                contentType: 'image/png',
                size: 1000,
              },
            },
          ],
          referenceAttachments: {},
        },
      };

      const result = await step.process(context);

      expect(mockRAGService.generateResponse).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          preprocessedAttachments: expect.arrayContaining([
            expect.objectContaining({ description: 'A sunset' }),
          ]),
        }),
        expect.objectContaining({
          userApiKey: 'sk-test-key',
          isGuestMode: false,
        })
      );
      expect(result.result?.attachmentDescriptions).toBe('Image: A sunset');
    });

    it('should return failure result when RAG service throws', async () => {
      vi.mocked(mockRAGService.generateResponse).mockRejectedValue(
        new Error('Model rate limit exceeded')
      );

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result).toBeDefined();
      expect(result.result?.success).toBe(false);
      expect(result.result?.error).toBe('Model rate limit exceeded');
      expect(result.result?.personalityErrorMessage).toBe('Sorry, something went wrong.');
      // Verify error metadata includes model/provider/config info for footer display
      expect(result.result?.metadata?.modelUsed).toBe('anthropic/claude-sonnet-4');
      expect(result.result?.metadata?.providerUsed).toBe('openrouter');
      expect(result.result?.metadata?.configSource).toBe('personality');
      expect(result.result?.metadata?.isGuestMode).toBe(false);
    });

    it('should handle unknown error type', async () => {
      vi.mocked(mockRAGService.generateResponse).mockRejectedValue('String error');

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result?.success).toBe(false);
      expect(result.result?.error).toBe('Unknown error');
      // Verify error metadata includes model/provider/config info for footer display
      expect(result.result?.metadata?.modelUsed).toBe('anthropic/claude-sonnet-4');
      expect(result.result?.metadata?.providerUsed).toBe('openrouter');
      expect(result.result?.metadata?.configSource).toBe('personality');
      expect(result.result?.metadata?.isGuestMode).toBe(false);
    });

    it('should return failure with EMPTY_RESPONSE when content is empty after post-processing', async () => {
      // This simulates a reasoning model returning only thinking content but no visible response
      const ragResponse: RAGResponse = {
        content: '', // Empty content after thinking extraction
        retrievedMemories: 2,
        tokensIn: 100,
        tokensOut: 50,
        thinkingContent: 'I was thinking about the question...',
        modelUsed: 'deepseek/deepseek-r1',
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result).toBeDefined();
      expect(result.result?.success).toBe(false);
      expect(result.result?.error).toContain('empty response');
      expect(result.result?.personalityErrorMessage).toBe('Sorry, something went wrong.');
      expect(result.result?.errorInfo?.category).toBe('empty_response');
      expect(result.result?.errorInfo?.type).toBe('transient');
      // Verify thinking content is preserved in metadata for display
      expect(result.result?.metadata?.thinkingContent).toBe('I was thinking about the question...');
    });

    it('should include referenced messages descriptions in result', async () => {
      const ragResponse: RAGResponse = {
        content: 'Response',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
        referencedMessagesDescriptions: '[Referenced Message 1]: Previous context',
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result?.referencedMessagesDescriptions).toBe(
        '[Referenced Message 1]: Previous context'
      );
    });

    it('should pass provider from auth to result metadata', async () => {
      const ragResponse: RAGResponse = {
        content: 'Response',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const context: GenerationContext = {
        job: createMockJob(),
        startTime: Date.now(),
        config: baseConfig,
        auth: {
          apiKey: 'key',
          provider: AIProvider.ZaiCoding,
          isGuestMode: false,
          providerRoutingOptOut: false,
          keyProvenance: 'user',
          effectiveTier: 'paid',
          audioProviderKeys: new Map(),
        },
        preparedContext: basePreparedContext,
      };

      const result = await step.process(context);

      expect(result.result?.metadata?.providerUsed).toBe(AIProvider.ZaiCoding);
    });

    describe('footerStyle propagation', () => {
      const configOverridesWithFooterHidden: ResolvedConfigOverrides = {
        maxMessages: 50,
        maxAge: null,
        maxImages: 10,
        memoryScoreThreshold: 0.5,
        memoryLimit: 20,
        crossChannelHistoryEnabled: false,
        crossChannelMaxMessages: null,
        sameChannelRenderMode: 'both',
        sameChannelVerbatimExchanges: 10,
        shareLtmAcrossPersonalities: false,
        footerStyle: 'off',
        voiceResponseMode: 'always' as const,
        voiceTranscriptionEnabled: true,
        shareHistoryAcrossPersonalities: 'always' as const,
        sources: {
          maxMessages: 'hardcoded' as const,
          maxAge: 'hardcoded' as const,
          maxImages: 'hardcoded' as const,
          memoryScoreThreshold: 'hardcoded' as const,
          memoryLimit: 'hardcoded' as const,
          crossChannelHistoryEnabled: 'hardcoded' as const,
          crossChannelMaxMessages: 'hardcoded' as const,
          sameChannelRenderMode: 'hardcoded' as const,
          sameChannelVerbatimExchanges: 'hardcoded' as const,
          shareLtmAcrossPersonalities: 'hardcoded' as const,
          footerStyle: 'user-default' as const,
          voiceResponseMode: 'hardcoded' as const,
          voiceTranscriptionEnabled: 'hardcoded' as const,
          shareHistoryAcrossPersonalities: 'hardcoded' as const,
        },
        parentValues: {
          maxMessages: 50,
          maxAge: null,
          maxImages: 10,
          memoryScoreThreshold: 0.5,
          memoryLimit: 20,
          crossChannelHistoryEnabled: false,
          crossChannelMaxMessages: null,
          sameChannelRenderMode: 'both',
          sameChannelVerbatimExchanges: 10,
          shareLtmAcrossPersonalities: false,
          footerStyle: 'compact',
          voiceResponseMode: 'always',
          voiceTranscriptionEnabled: true,
          shareHistoryAcrossPersonalities: 'always',
        },
      };

      it('should propagate footerStyle=off in success metadata', async () => {
        const ragResponse: RAGResponse = {
          content: 'Response',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
        };
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
          configOverrides: configOverridesWithFooterHidden,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.footerStyle).toBe('off');
      });

      it('should propagate footerStyle=off in error metadata', async () => {
        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(new Error('API error'));

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
          configOverrides: configOverridesWithFooterHidden,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(false);
        expect(result.result?.metadata?.footerStyle).toBe('off');
      });

      it('should propagate footerStyle=off in empty response metadata', async () => {
        const ragResponse: RAGResponse = {
          content: '',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
        };
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
          configOverrides: configOverridesWithFooterHidden,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(false);
        expect(result.result?.metadata?.footerStyle).toBe('off');
      });
    });

    it('should pass guild info from job context to RAG service', async () => {
      // This test prevents regression of the bug where activePersonaGuildInfo
      // and participantGuildInfo were not being passed from job context to
      // the ConversationContext used by the RAG service
      const ragResponse: RAGResponse = {
        content: 'Response with guild context',
        retrievedMemories: 0,
        tokensIn: 10,
        tokensOut: 5,
      };

      vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

      const guildInfo = {
        roles: ['Admin', 'Moderator', 'Member'],
        displayColor: '#FF5500',
        joinedAt: '2023-01-15T10:00:00.000Z',
      };

      const participantGuildInfo = {
        'discord:123456': {
          roles: ['VIP', 'Supporter'],
          displayColor: '#00FF00',
        },
      };

      const jobData = createValidJobData();
      jobData.context.activePersonaGuildInfo = guildInfo;
      jobData.context.participantGuildInfo = participantGuildInfo;

      const context: GenerationContext = {
        job: createMockJob(jobData),
        startTime: Date.now(),
        config: baseConfig,
        auth: baseAuth,
        preparedContext: basePreparedContext,
      };

      await step.process(context);

      // Verify guild info was passed to RAG service
      expect(mockRAGService.generateResponse).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          activePersonaGuildInfo: guildInfo,
          participantGuildInfo: participantGuildInfo,
        }),
        expect.anything()
      );
    });

    describe('quotaFallback metadata assembly (the announce-carrier seam)', () => {
      const proactiveSwap = {
        fromModel: 'configured/original',
        toModel: 'fallback/model',
        category: ApiErrorCategory.QUOTA_EXCEEDED,
        mode: 'proactive',
      } as const;

      it('success path: a proactive swap from AuthStep rides result metadata', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: 'ok',
          modelUsed: 'fallback/model',
        } as RAGResponse);

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: { ...baseAuth, quotaFallback: proactiveSwap },
          preparedContext: basePreparedContext,
        });

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.quotaFallback).toEqual(proactiveSwap);
      });

      it('failure path: a proactive swap still rides the ERROR metadata (never silent — the failed attempt ran the fallback model)', async () => {
        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(
          new Error('fresh HTTP error on the fallback model')
        );

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: { ...baseAuth, quotaFallback: proactiveSwap },
          preparedContext: basePreparedContext,
        });

        expect(result.result?.success).toBe(false);
        // The footer must be able to explain why modelUsed is the fallback.
        expect(result.result?.metadata?.quotaFallback).toEqual(proactiveSwap);
      });

      it('forwards inheritedQuotaCategory from auth into the attempt opts (hop 2)', async () => {
        // The demotion's category crosses THREE hops: promotionDemotion ->
        // AuthStep -> GenerationStep -> quotaFallbackRunner. Every hop copies an
        // OPTIONAL field, so dropping any one of them compiles cleanly and the
        // reactive retarget silently dead-ends. AuthStep.test.ts pins hop 1;
        // this pins hop 2, which shipped unpinned and was caught in review.
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: 'ok',
          modelUsed: 'configured/original',
        } as RAGResponse);

        await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: { ...baseAuth, inheritedQuotaCategory: ApiErrorCategory.QUOTA_EXCEEDED },
          preparedContext: basePreparedContext,
        });

        expect(quotaFallbackOptsSpy).toHaveBeenCalledWith(
          expect.objectContaining({ inheritedQuotaCategory: ApiErrorCategory.QUOTA_EXCEEDED })
        );
      });

      it('leaves inheritedQuotaCategory absent when auth carries none', async () => {
        // Absence must stay absence — a defaulted value here would make every
        // request look demotion-derived and retarget on unrelated failures.
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: 'ok',
          modelUsed: 'configured/original',
        } as RAGResponse);

        await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(quotaFallbackOptsSpy).toHaveBeenCalledWith(
          expect.objectContaining({ inheritedQuotaCategory: undefined })
        );
      });

      it('failure path without any swap: quotaFallback stays absent', async () => {
        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(new Error('plain failure'));

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(result.result?.success).toBe(false);
        expect(result.result?.metadata?.quotaFallback).toBeUndefined();
      });
    });

    describe('piggyback pair forwarding on the failure branches', () => {
      const denied = { ...baseAuth, piggybackSkipped: true, piggybackModel: 'z-ai/glm-5.3-flash' };
      const run = (auth: typeof baseAuth) =>
        step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth,
          preparedContext: basePreparedContext,
        });

      it('empty-after-retries failure carries the pair', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
          content: '',
        } as RAGResponse);
        const result = await run(denied);
        expect(result.result?.errorInfo?.category).toBe('empty_response');
        expect(result.result?.metadata?.piggybackSkipped).toBe(true);
        expect(result.result?.metadata?.piggybackModel).toBe('z-ai/glm-5.3-flash');
      });

      it('catch-path failure carries the pair', async () => {
        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(new Error('boom'));
        const result = await run(denied);
        expect(result.result?.success).toBe(false);
        expect(result.result?.metadata?.piggybackSkipped).toBe(true);
        expect(result.result?.metadata?.piggybackModel).toBe('z-ai/glm-5.3-flash');
      });

      it('catch-path failure without a denial leaves both absent', async () => {
        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(new Error('boom'));
        const result = await run(baseAuth);
        expect(result.result?.success).toBe(false);
        expect(result.result?.metadata?.piggybackSkipped).toBeUndefined();
        expect(result.result?.metadata?.piggybackModel).toBeUndefined();
      });
    });

    describe('RetryError unwrapping', () => {
      it('should unwrap RetryError to classify underlying API error', async () => {
        // Create an underlying authentication error
        const authError = new Error('Invalid API key');
        // Wrap it in a RetryError
        const retryError = new RetryError('All retries failed', 3, authError);

        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(retryError);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(false);
        // Both the diagnostic message and the category come from the UNWRAPPED
        // error: the RetryError's own text is a generic wrapper that buries the
        // provider detail, so `result.error` leads with the root cause.
        expect(result.result?.error).toBe('Invalid API key');
        // The underlying error contains 'Invalid API key' which matches authentication pattern
        expect(result.result?.errorInfo?.category).toBe('authentication');
      });

      it('should classify underlying rate limit error from RetryError', async () => {
        const rateLimitError = new Error('Rate limit exceeded');
        const retryError = new RetryError('Max retries reached', 3, rateLimitError);

        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(retryError);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(false);
        expect(result.result?.errorInfo?.category).toBe('rate_limit');
      });

      it('should handle RetryError with null lastError', async () => {
        const retryError = new RetryError('Timed out', 3, null);

        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(retryError);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(false);
        // With null lastError, should fall back to unknown error classification
        expect(result.result?.errorInfo?.category).toBe('unknown');
      });
    });

    describe('cross-turn duplication detection and retry', () => {
      const previousBotResponse =
        '*slow smile* I accept that victory graciously. Well played, my friend.';

      it('should not retry when response is different from previous', async () => {
        const ragResponse: RAGResponse = {
          content: 'This is a completely different response about something else entirely.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponse },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe(ragResponse.content);
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(false);
        // Should only call generateResponse once (no retry)
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(1);
      });

      it('should retry when response is too similar to previous turn', async () => {
        // First call returns duplicate, second call returns unique
        const duplicateResponse: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
        };

        const uniqueResponse: RAGResponse = {
          content: 'Ah, you have bested me this time! A worthy opponent indeed.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 45,
          modelUsed: 'test-model',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateResponse)
          .mockResolvedValueOnce(uniqueResponse);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponse },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // Should use the retry response
        expect(result.result?.content).toBe(uniqueResponse.content);
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(true);
        // Should call generateResponse twice (original + retry)
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should use last response if all retries produce duplicates', async () => {
        // All 3 calls return duplicates (matches RETRY_CONFIG.MAX_ATTEMPTS = 3)
        // Each response must be >85% similar to previousBotResponse to trigger retry
        const duplicateResponse1: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
        };

        const duplicateResponse2: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my dear friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 48,
        };

        const duplicateResponse3: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, dear friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 47,
          modelUsed: 'test-model',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateResponse1)
          .mockResolvedValueOnce(duplicateResponse2)
          .mockResolvedValueOnce(duplicateResponse3);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponse },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // Should use the last response (even though it's also a duplicate)
        expect(result.result?.content).toBe(
          '*slow smile* I accept that victory graciously. Well played, dear friend.'
        );
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(true);
        // Should try 3 times (1 initial + 2 retries, matching RETRY_CONFIG.MAX_ATTEMPTS)
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(3);
      });

      it('should not retry when no previous assistant message exists', async () => {
        const ragResponse: RAGResponse = {
          content: 'Hello! Nice to meet you.',
          retrievedMemories: 0,
          tokensIn: 50,
          tokensOut: 20,
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        // History with only user messages
        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [{ role: 'user', content: 'Hello!' }],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(false);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(1);
      });

      it('should not retry for short responses that may legitimately repeat', async () => {
        const shortResponse: RAGResponse = {
          content: 'Thank you!',
          retrievedMemories: 0,
          tokensIn: 50,
          tokensOut: 10,
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(shortResponse);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Thanks for your help!' },
            { role: 'assistant', content: 'Thank you!' },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // Short responses should not trigger retry even if identical
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(false);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(1);
      });

      it('should retry when response matches an OLDER assistant message (not just the most recent)', async () => {
        // This is the key bug fix: detecting duplicates of messages from several turns back
        const olderResponse = '*The darkness ripples* This is wisdom from several turns ago.';
        const middleResponse = '*The shadows shift* A completely different response in between.';
        const recentResponse = '*The void speaks* Yet another unique response here.';

        // First call duplicates the OLDEST message in history
        const duplicateOfOlder: RAGResponse = {
          content: '*The darkness ripples* This is wisdom from several turns ago.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
        };

        // Second call returns unique response
        const uniqueResponse: RAGResponse = {
          content: '*A new whisper emerges* This is a completely fresh response.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 45,
          modelUsed: 'test-model',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateOfOlder)
          .mockResolvedValueOnce(uniqueResponse);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            // Older conversation
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: olderResponse }, // <- DUPLICATE OF THIS
            { role: 'user', content: 'Second question' },
            { role: 'assistant', content: middleResponse },
            { role: 'user', content: 'Third question' },
            { role: 'assistant', content: recentResponse }, // <- This is most recent
            // New user message that triggers generation
            { role: 'user', content: 'Fourth question' },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // Should detect duplication against the older message and retry
        expect(result.result?.content).toBe(uniqueResponse.content);
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(true);
        // Should call generateResponse twice (original + retry)
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should detect duplicates using MessageRole enum values (production format)', async () => {
        // Production uses MessageRole enum values, not string literals
        // This test ensures the enum comparison works correctly
        const previousBotContent =
          '*Katie adjusts her microphone* Listen here, darling, I do not repeat myself... usually.';

        const duplicateResponse: RAGResponse = {
          content:
            '*Katie adjusts her microphone* Listen here, darling, I do not repeat myself... usually.',
          retrievedMemories: 3,
          tokensIn: 150,
          tokensOut: 60,
        };

        const uniqueResponse: RAGResponse = {
          content:
            '*Katie smirks* Oh how the tables have turned! Let me tell you something different now.',
          retrievedMemories: 3,
          tokensIn: 150,
          tokensOut: 55,
          modelUsed: 'test-model',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateResponse)
          .mockResolvedValueOnce(uniqueResponse);

        // Use MessageRole enum explicitly (simulates production data from BullMQ)
        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: MessageRole.User, content: 'Hello Katie!' },
            { role: MessageRole.Assistant, content: previousBotContent },
            { role: MessageRole.User, content: '*sigh* yes Ms. Killjoy' },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // Should detect duplicate and retry
        expect(result.result?.content).toBe(uniqueResponse.content);
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(true);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should detect duplicates in 18-message history (production scenario)', async () => {
        // Simulates the exact production scenario: 18 messages, alternating user/assistant
        // A duplicate of the most recent assistant message should be detected
        const longBotResponse =
          '*The demon queen tilts her head contemplatively* Ah yes, I see what you mean. ' +
          'The darkness has a way of revealing truths that the light would hide. ' +
          'Let me share some ancient wisdom with you on this matter.';

        const duplicateResponse: RAGResponse = {
          content: longBotResponse, // Exact duplicate
          retrievedMemories: 5,
          tokensIn: 200,
          tokensOut: 80,
        };

        const uniqueResponse: RAGResponse = {
          content:
            '*A sinister chuckle escapes* Now that is a completely different perspective entirely!',
          retrievedMemories: 5,
          tokensIn: 200,
          tokensOut: 75,
          modelUsed: 'test-model',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateResponse)
          .mockResolvedValueOnce(uniqueResponse);

        // Build 18-message history alternating user/assistant (9 pairs)
        // Use MessageRole enum like production
        const history: { role: MessageRole; content: string }[] = [];
        for (let i = 0; i < 9; i++) {
          history.push({
            role: MessageRole.User,
            content: `User message ${i + 1}: Some question or comment here.`,
          });
          if (i < 8) {
            history.push({
              role: MessageRole.Assistant,
              content: `Assistant response ${i + 1}: A unique response to the user.`,
            });
          } else {
            // The 9th (most recent) assistant message is the one we'll duplicate
            history.push({
              role: MessageRole.Assistant,
              content: longBotResponse,
            });
          }
        }

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: history,
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // Should detect duplicate of most recent assistant message and retry
        expect(result.result?.content).toBe(uniqueResponse.content);
        expect(result.result?.metadata?.crossTurnDuplicateDetected).toBe(true);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should preserve reasoning from first attempt when retry has no reasoning', async () => {
        // First attempt: has reasoning but content is duplicate
        const duplicateWithReasoning: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          thinkingContent: 'Let me think about how to respond to this situation...',
        };

        // Second attempt: unique content but no reasoning (model didn't produce it at high temp)
        const uniqueNoReasoning: RAGResponse = {
          content: 'A completely different and unique response here.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 45,
          modelUsed: 'test-model',
          // No thinkingContent
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateWithReasoning)
          .mockResolvedValueOnce(uniqueNoReasoning);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponse },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe(uniqueNoReasoning.content);
        // Reasoning from the first attempt should be preserved
        expect(result.result?.metadata?.thinkingContent).toBe(
          'Let me think about how to respond to this situation...'
        );
      });

      it('should use latest reasoning when retry also has reasoning', async () => {
        const duplicateWithReasoning: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          thinkingContent: 'First attempt reasoning...',
        };

        const uniqueWithReasoning: RAGResponse = {
          content: 'A completely different and unique response here.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 45,
          modelUsed: 'test-model',
          thinkingContent: 'Retry reasoning - this should be used.',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateWithReasoning)
          .mockResolvedValueOnce(uniqueWithReasoning);

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponse },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        // When retry has its own reasoning, use it (not the preserved one)
        expect(result.result?.metadata?.thinkingContent).toBe(
          'Retry reasoning - this should be used.'
        );
      });

      it('should isolate context mutations across retry attempts', async () => {
        // This test verifies the fix for the repetition bug:
        // The RAG service mutates rawConversationHistory (e.g., injectImageDescriptions),
        // so each retry must get a fresh copy of the context to prevent mutations
        // from attempt 1 affecting attempt 2+.

        const duplicateResponse: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
        };

        const uniqueResponse: RAGResponse = {
          content: 'A completely unique response that is different.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 45,
        };

        // Track all contexts passed to generateResponse
        const capturedContexts: { historyLength: number; hasImageDescriptions: boolean }[] = [];

        vi.mocked(mockRAGService.generateResponse).mockImplementation(
          async (_personality, _message, context) => {
            // Capture context state BEFORE mutation
            const entry = context.rawConversationHistory?.[0];
            capturedContexts.push({
              historyLength: context.rawConversationHistory?.length ?? 0,
              hasImageDescriptions: !!entry?.messageMetadata?.imageDescriptions,
            });

            // Simulate mutation that happens in injectImageDescriptions
            // This would pollute subsequent retries if context wasn't cloned
            if (context.rawConversationHistory?.[0]) {
              context.rawConversationHistory[0].messageMetadata ??= {};
              context.rawConversationHistory[0].messageMetadata.imageDescriptions = [
                { filename: 'test.png', description: 'A test image' },
              ];
            }

            // First call returns duplicate, second returns unique
            return capturedContexts.length === 1 ? duplicateResponse : uniqueResponse;
          }
        );

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponse },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe(uniqueResponse.content);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);

        // CRITICAL: Both calls should receive context WITHOUT pre-existing imageDescriptions
        // If context cloning is working, the second call should NOT see mutations from the first
        expect(capturedContexts).toHaveLength(2);
        expect(capturedContexts[0].hasImageDescriptions).toBe(false);
        expect(capturedContexts[1].hasImageDescriptions).toBe(false); // Should be fresh copy!
      });
    });

    describe('leaked chain-of-thought retry', () => {
      it('should retry when onlyThinkingProduced is true', async () => {
        const leakedResponse: RAGResponse = {
          content:
            'The user is asking about X.\nKey elements: tone, style.\nI should respond with Y.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          onlyThinkingProduced: true,
        };
        const goodResponse: RAGResponse = {
          content: '*smiles* Here is a proper roleplay response.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          onlyThinkingProduced: false,
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(leakedResponse)
          .mockResolvedValueOnce(goodResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe(goodResponse.content);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should fail as EMPTY_RESPONSE, not send, when all attempts produce leaked thinking', async () => {
        const leakedResponse1: RAGResponse = {
          content: 'The user is asking about X.\nI should respond with Y.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          onlyThinkingProduced: true,
        };
        const leakedResponse2: RAGResponse = {
          content: 'Key elements: tone.\nI need to stay in character.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          onlyThinkingProduced: true,
        };
        const leakedResponse3: RAGResponse = {
          content: 'Check against constraints.\nLet me think about this.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          onlyThinkingProduced: true,
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(leakedResponse1)
          .mockResolvedValueOnce(leakedResponse2)
          .mockResolvedValueOnce(leakedResponse3);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        // Leaked chain-of-thought is never sent: the exhausted run fails as an
        // EMPTY_RESPONSE, and the leaked text appears nowhere in the result.
        expect(result.result?.success).toBe(false);
        expect(result.result?.errorInfo?.category).toBe(ApiErrorCategory.EMPTY_RESPONSE);
        expect(JSON.stringify(result.result)).not.toContain('Let me think about this');
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(3);
      });
    });

    describe('rejected replies are delivered but not remembered', () => {
      const LEAK = 'The user is asking about X.\nI should respond with Y.';
      const PRIOR_REPLY = '*slow smile* I accept that victory graciously. Well played, my friend.';
      const ECHO_MESSAGE =
        'Tell me about the garden you were describing yesterday, the one behind the old chapel.';
      const withHistory: PreparedContext = {
        ...basePreparedContext,
        rawConversationHistory: [
          { role: 'user', content: 'Previous message' },
          { role: 'assistant', content: PRIOR_REPLY },
        ],
      };
      const skippedDeferred = {
        messageId: 'msg-skip-1',
        authorId: 'user-skip-1',
        deferredData: {
          contentForEmbedding: 'skipped text',
          responseContent: 'reply',
          personaId: 'persona-skip-1',
        },
      };
      const withMemory = (content: string, onlyThinkingProduced = false): RAGResponse => ({
        content,
        retrievedMemories: 2,
        tokensIn: 100,
        tokensOut: 50,
        modelUsed: 'test-model',
        onlyThinkingProduced,
        deferredMemoryData: {
          contentForEmbedding: 'User message',
          responseContent: content,
          personaId: 'persona-123',
        },
        skippedDeferredMemories: [skippedDeferred],
      });
      const run = (job: Job<LLMGenerationJobData>, preparedContext: PreparedContext) =>
        step.process({
          job,
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext,
        });

      it('fails as EMPTY_RESPONSE and stores no memory when every attempt is leaked', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(withMemory(LEAK, true));

        const out = await run(createMockJob(), basePreparedContext);

        expect(out.result?.success).toBe(false);
        expect(out.result?.errorInfo?.category).toBe(ApiErrorCategory.EMPTY_RESPONSE);
        expect(out.result?.errorInfo?.technicalMessage).toContain('leaked chain-of-thought');
        expect(JSON.stringify(out.result)).not.toContain('I should respond with Y');
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
      });

      it('delivers a duplicate that exhausted the retries and stores neither memory', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(withMemory(PRIOR_REPLY));

        const out = await run(createMockJob(), withHistory);

        expect(out.result?.success).toBe(true);
        expect(out.result?.content).toBe(PRIOR_REPLY);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(3);
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
      });

      it('delivers an echo that exhausted the retries and stores neither memory', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(withMemory(ECHO_MESSAGE));

        const out = await run(createMockJob({ message: ECHO_MESSAGE }), basePreparedContext);

        expect(out.result?.success).toBe(true);
        expect(out.result?.content).toBe(ECHO_MESSAGE);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(3);
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
      });

      it('stores both the main and the skipped memory once a duplicate is followed by a good reply', async () => {
        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(withMemory(PRIOR_REPLY))
          .mockResolvedValueOnce(
            withMemory('A fresh and totally different reply about another topic entirely')
          );

        const out = await run(createMockJob(), withHistory);

        expect(out.result?.success).toBe(true);
        expect(out.result?.content).toContain('totally different');
        expect(mockRAGService.storeDeferredMemory).toHaveBeenCalledTimes(2);
      });

      it('reports empty id arrays for a reroll job whose duplicate exhausted the retries', async () => {
        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(withMemory(PRIOR_REPLY));
        const data = createValidJobData();
        data.context.reroll = {
          rowId: 'row-1',
          attemptId: 'attempt-1',
          payerUserId: 'operator-999',
        };

        const out = await run(createMockJob(data), withHistory);

        expect(out.result?.success).toBe(true);
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
        expect(out.result?.metadata?.rerollMemory).toEqual({
          rowId: 'row-1',
          attemptId: 'attempt-1',
          memoryIds: [],
          pendingIds: [],
        });
      });
    });

    describe('fallback response on LLM failure', () => {
      const previousBotResponseForFallback =
        '*slow smile* I accept that victory graciously. Well played, my friend.';

      it('should return duplicate as fallback when later LLM call fails', async () => {
        // Attempt 1: valid content but detected as duplicate → stored as fallback
        const duplicateResponse: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
        };

        // Attempt 2: LLM invocation fails entirely (e.g., 400 from provider)
        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateResponse)
          .mockRejectedValueOnce(new Error('Provider returned 400'));

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponseForFallback },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        // Should succeed with the duplicate response as fallback
        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe(duplicateResponse.content);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should propagate error when no fallback available', async () => {
        // First and only attempt fails — no fallback to use
        vi.mocked(mockRAGService.generateResponse).mockRejectedValue(
          new Error('Provider returned 400')
        );

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        // Should fail since no fallback exists (caught by outer try-catch in process())
        expect(result.result?.success).toBe(false);
        expect(result.result?.error).toBe('Provider returned 400');
      });

      it('should return empty response as fallback when later LLM call fails', async () => {
        // Attempt 1: empty content (e.g., model produced only thinking blocks)
        // → stored as fallback
        const emptyResponse: RAGResponse = {
          content: '',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          thinkingContent: 'I was thinking deeply but produced no visible output...',
          modelUsed: 'test-model',
        };

        // Attempt 2: also empty → stored as fallback
        // Attempt 3: LLM fails entirely
        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(emptyResponse)
          .mockResolvedValueOnce(emptyResponse)
          .mockRejectedValueOnce(new Error('Provider returned 400'));

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        // Should succeed with the empty fallback — the empty response handling
        // in process() will then report it as EMPTY_RESPONSE, but the key is
        // that we didn't propagate the 400 error
        expect(result.result).toBeDefined();
        // The empty content triggers the "all retries empty" path in process()
        expect(result.result?.error).toContain('empty response');
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(3);
      });

      it('should preserve thinking content from fallback response', async () => {
        // Attempt 1: duplicate with thinking content
        const duplicateWithThinking: RAGResponse = {
          content: '*slow smile* I accept that victory graciously. Well played, my friend.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          thinkingContent: 'Let me consider how to respond to this compliment...',
          modelUsed: 'test-model',
        };

        // Attempt 2: LLM fails
        vi.mocked(mockRAGService.generateResponse)
          .mockResolvedValueOnce(duplicateWithThinking)
          .mockRejectedValueOnce(new Error('Provider returned 400'));

        const contextWithHistory: PreparedContext = {
          ...basePreparedContext,
          rawConversationHistory: [
            { role: 'user', content: 'Previous message' },
            { role: 'assistant', content: previousBotResponseForFallback },
          ],
        };

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: contextWithHistory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.thinkingContent).toBe(
          'Let me consider how to respond to this compliment...'
        );
      });
    });

    describe('deferred memory storage', () => {
      const basePreparedContextForMemory: PreparedContext = {
        rawConversationHistory: [],
        participants: [],
      };

      const baseConfigForMemory: ResolvedConfig = {
        effectivePersonality: TEST_PERSONALITY,
        configSource: 'personality',
      };

      const baseAuthForMemory: ResolvedAuth = {
        apiKey: 'sk-test-key',
        provider: AIProvider.OpenRouter,
        isGuestMode: false,
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        audioProviderKeys: new Map(),
      };

      it('should call storeDeferredMemory when deferredMemoryData is present', async () => {
        const ragResponse: RAGResponse = {
          content: 'Hello! Here is my response.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          deferredMemoryData: {
            contentForEmbedding: 'User message content',
            responseContent: 'Hello! Here is my response.',
            personaId: 'persona-123',
          },
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfigForMemory,
          auth: baseAuthForMemory,
          preparedContext: basePreparedContextForMemory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(mockRAGService.storeDeferredMemory).toHaveBeenCalledOnce();
        // Verify it was called with correct personality and deferred data
        const calls = vi.mocked(mockRAGService.storeDeferredMemory).mock.calls;
        expect(calls[0][0]).toBe(TEST_PERSONALITY); // effectivePersonality
        expect(calls[0][2]).toEqual(ragResponse.deferredMemoryData); // deferredMemoryData
      });

      describe('rerollMemory metadata', () => {
        const rerollResponse = (incognito: boolean): RAGResponse => ({
          content: 'Rerolled reply',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          incognitoModeActive: incognito,
          deferredMemoryData: {
            contentForEmbedding: 'User message',
            responseContent: 'Rerolled reply',
            personaId: 'persona-123',
          },
        });

        const rerollJob = () => {
          const data = createValidJobData();
          data.context.reroll = {
            rowId: 'row-1',
            attemptId: 'attempt-1',
            payerUserId: 'operator-999',
          };
          return createMockJob(data);
        };

        const run = (job: Job<LLMGenerationJobData>) =>
          step.process({
            job,
            startTime: Date.now(),
            config: baseConfigForMemory,
            auth: baseAuthForMemory,
            preparedContext: basePreparedContextForMemory,
          });

        it('reports the ids the memory store wrote, for a reroll job', async () => {
          vi.mocked(mockRAGService.generateResponse).mockResolvedValue(rerollResponse(false));
          vi.mocked(mockRAGService.storeDeferredMemory).mockResolvedValue({
            memoryIds: ['mem-1', 'mem-2'],
            pendingIds: ['pend-1'],
          });

          const out = await run(rerollJob());

          expect(out.result?.metadata?.rerollMemory).toEqual({
            rowId: 'row-1',
            attemptId: 'attempt-1',
            memoryIds: ['mem-1', 'mem-2'],
            pendingIds: ['pend-1'],
          });
        });

        it('reports empty arrays for a reroll job that stored nothing (incognito)', async () => {
          vi.mocked(mockRAGService.generateResponse).mockResolvedValue(rerollResponse(true));

          const out = await run(rerollJob());

          expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
          expect(out.result?.metadata?.rerollMemory).toEqual({
            rowId: 'row-1',
            attemptId: 'attempt-1',
            memoryIds: [],
            pendingIds: [],
          });
        });

        it.each(['summon', 'session'] as const)(
          'reports the %s incognito kind in the result metadata and stores no memory',
          async kind => {
            vi.mocked(mockRAGService.generateResponse).mockResolvedValue({
              ...rerollResponse(true),
              incognitoKind: kind,
            });
            const job = rerollJob();
            job.data.context.reroll = {
              rowId: 'row-1',
              attemptId: 'attempt-1',
              skipMemoryWrite: true,
              payerUserId: 'operator-999',
            };

            const out = await run(job);

            expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
            expect(out.result?.metadata?.incognitoKind).toBe(kind);
          }
        );

        it('omits rerollMemory for an ordinary job even when memory was stored', async () => {
          vi.mocked(mockRAGService.generateResponse).mockResolvedValue(rerollResponse(false));
          vi.mocked(mockRAGService.storeDeferredMemory).mockResolvedValue({
            memoryIds: ['mem-1'],
            pendingIds: [],
          });

          const out = await run(createMockJob());

          expect(out.result?.metadata).not.toHaveProperty('rerollMemory');
        });
      });

      it('should NOT call storeDeferredMemory when incognitoModeActive is true', async () => {
        const ragResponse: RAGResponse = {
          content: 'Hello from incognito!',
          retrievedMemories: 0,
          tokensIn: 100,
          tokensOut: 50,
          incognitoModeActive: true,
          deferredMemoryData: {
            contentForEmbedding: 'User message',
            responseContent: 'Hello from incognito!',
            personaId: 'persona-123',
          },
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfigForMemory,
          auth: baseAuthForMemory,
          preparedContext: basePreparedContextForMemory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
      });

      it('should NOT call storeDeferredMemory when deferredMemoryData is undefined', async () => {
        const ragResponse: RAGResponse = {
          content: 'Hello! No memory to store.',
          retrievedMemories: 0,
          tokensIn: 100,
          tokensOut: 50,
          // No deferredMemoryData
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfigForMemory,
          auth: baseAuthForMemory,
          preparedContext: basePreparedContextForMemory,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
      });

      it('should succeed even if storeDeferredMemory throws an error', async () => {
        const ragResponse: RAGResponse = {
          content: 'Hello! Memory storage will fail.',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          deferredMemoryData: {
            contentForEmbedding: 'User message content',
            responseContent: 'Hello! Memory storage will fail.',
            personaId: 'persona-123',
          },
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);
        vi.mocked(mockRAGService.storeDeferredMemory).mockRejectedValue(
          new Error('Database connection failed')
        );

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfigForMemory,
          auth: baseAuthForMemory,
          preparedContext: basePreparedContextForMemory,
        };

        // Should NOT throw - job should succeed despite memory storage failure
        const result = await step.process(context);

        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe('Hello! Memory storage will fail.');
        expect(mockRAGService.storeDeferredMemory).toHaveBeenCalledOnce();
      });

      it('stores no deferred or skipped memories when retries are exhausted on empty content', async () => {
        const ragResponse: RAGResponse = {
          content: '',
          retrievedMemories: 2,
          tokensIn: 100,
          tokensOut: 50,
          deferredMemoryData: {
            contentForEmbedding: 'User message content',
            responseContent: '',
            personaId: 'persona-123',
          },
          skippedDeferredMemories: [
            {
              messageId: 'msg-skip-1',
              authorId: 'user-skip-1',
              deferredData: {
                contentForEmbedding: 'Skipped trigger text',
                responseContent: '',
                personaId: 'persona-123',
              },
            },
          ],
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValue(ragResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfigForMemory,
          auth: baseAuthForMemory,
          preparedContext: basePreparedContextForMemory,
        };

        const result = await step.process(context);

        // Exhausted-empty → failure result, and neither the primary nor the
        // skipped stores fire (both sit below the empty-content early return).
        expect(result.result?.success).toBe(false);
        expect(mockRAGService.storeDeferredMemory).not.toHaveBeenCalled();
      });
    });

    describe('auto-promotion retry-with-fallback', () => {
      // Defense in depth against z.ai catalog drift. When ProviderRouter
      // promoted an OpenRouter `z-ai/<model>` request to z.ai-direct, AuthStep
      // attaches `wasAutoPromoted=true` + `fallback={openrouter route}`. If the
      // z.ai call fails, GenerationStep retries once via OpenRouter — the user
      // sees a successful response even when the whitelist is stale.

      const promotedConfig: ResolvedConfig = {
        // Post-AuthStep: provider already overridden to zai-coding, model stripped
        effectivePersonality: { ...TEST_PERSONALITY, provider: 'zai-coding', model: 'glm-5.1' },
        configSource: 'personality',
      };

      const promotedAuth: ResolvedAuth = {
        apiKey: 'zai-user-key',
        provider: AIProvider.ZaiCoding,
        isGuestMode: false,
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        effectiveTier: 'paid',
        audioProviderKeys: new Map(),
        wasAutoPromoted: true,
        fallback: {
          apiKey: 'sk-or-user-key',
          source: 'user',
          provider: 'openrouter',
          model: 'z-ai/glm-5.1', // original namespaced form
          isGuestMode: false,
        },
      };

      it('should retry via fallback when z.ai call fails (catalog drift defense)', async () => {
        const fallbackResponse: RAGResponse = {
          content: 'Hello from OpenRouter fallback!',
          retrievedMemories: 0,
          tokensIn: 50,
          tokensOut: 25,
          modelUsed: 'z-ai/glm-5.1',
        };

        vi.mocked(mockRAGService.generateResponse)
          .mockRejectedValueOnce(new Error('z.ai 404: model not found'))
          .mockResolvedValueOnce(fallbackResponse);

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: promotedConfig,
          auth: promotedAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        // Successful end-result via fallback
        expect(result.result?.success).toBe(true);
        expect(result.result?.content).toBe('Hello from OpenRouter fallback!');
        // generateResponse called twice: once with promoted (zai-coding) personality, once with fallback (openrouter)
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
        const firstCallPersonality = vi.mocked(mockRAGService.generateResponse).mock.calls[0]?.[0];
        const firstCallOpts = vi.mocked(mockRAGService.generateResponse).mock.calls[0]?.[3];
        expect(firstCallPersonality?.provider).toBe('zai-coding');
        expect(firstCallPersonality?.model).toBe('glm-5.1');
        expect(firstCallOpts?.userApiKey).toBe('zai-user-key');
        const secondCallPersonality = vi.mocked(mockRAGService.generateResponse).mock.calls[1]?.[0];
        const secondCallOpts = vi.mocked(mockRAGService.generateResponse).mock.calls[1]?.[3];
        expect(secondCallPersonality?.provider).toBe('openrouter');
        expect(secondCallPersonality?.model).toBe('z-ai/glm-5.1');
        expect(secondCallOpts?.userApiKey).toBe('sk-or-user-key');
      });

      it('threads the reactive breadcrumb to result metadata when the swap rescues a quota-class failure (the first-fallback footer gap)', async () => {
        // The seam this pins: a rate-limited z.ai primary + successful
        // OpenRouter swap must surface `quotaFallback` in the RESULT metadata
        // — the info was previously computed nowhere on this path, so the
        // first fallback response of a doom window rendered no breadcrumb.
        vi.mocked(mockRAGService.generateResponse)
          .mockRejectedValueOnce(new Error('429 Too Many Requests: rate limit exceeded'))
          .mockResolvedValueOnce({
            content: 'rescued',
            retrievedMemories: 0,
            tokensIn: 1,
            tokensOut: 1,
            modelUsed: 'z-ai/glm-5.1',
          } as RAGResponse);

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: promotedConfig,
          auth: promotedAuth,
          preparedContext: basePreparedContext,
        });

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.quotaFallback).toEqual({
          fromModel: 'glm-5.1',
          toModel: 'z-ai/glm-5.1',
          category: ApiErrorCategory.RATE_LIMIT,
          mode: 'reactive',
        });
      });

      it('non-quota swap reasons leave quotaFallback absent (catalog drift stays unannotated)', async () => {
        vi.mocked(mockRAGService.generateResponse)
          .mockRejectedValueOnce(new Error('z.ai 404: model not found'))
          .mockResolvedValueOnce({
            content: 'rescued',
            retrievedMemories: 0,
            tokensIn: 1,
            tokensOut: 1,
            modelUsed: 'z-ai/glm-5.1',
          } as RAGResponse);

        const result = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: promotedConfig,
          auth: promotedAuth,
          preparedContext: basePreparedContext,
        });

        expect(result.result?.success).toBe(true);
        expect(result.result?.metadata?.quotaFallback).toBeUndefined();
      });

      it('propagates the ORIGINAL error enriched with the fallback failure when both fail', async () => {
        // Both z.ai and OpenRouter fail — the root cause leads, but the message
        // carries BOTH halves so the user knows a fallback was attempted and why
        // it failed too.
        vi.mocked(mockRAGService.generateResponse)
          .mockRejectedValueOnce(new Error('z.ai 404: model not found'))
          .mockRejectedValueOnce(new Error('OpenRouter rate limited'));

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: promotedConfig,
          auth: promotedAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        // Failure result leads with the ORIGINAL z.ai error, composed with the
        // fallback's failure so the surfaced message tells the whole story.
        expect(result.result?.success).toBe(false);
        expect(result.result?.error).toBe(
          'z.ai 404: model not found — fallback via OpenRouter also failed: OpenRouter rate limited'
        );
        // Classification stability: the category derives from the PRISTINE
        // original message (MODEL_NOT_FOUND), NOT the composed string — the
        // "rate limited" wording in the fallback half must not flip it.
        expect(result.result?.errorInfo?.category).toBe(ApiErrorCategory.MODEL_NOT_FOUND);
        // The USER-VISIBLE seam: buildErrorContent renders errorInfo.technicalMessage
        // (result.error is log-only) — the compound story must land there too.
        expect(result.result?.errorInfo?.technicalMessage).toContain(
          'fallback via OpenRouter also failed: OpenRouter rate limited'
        );
        // Footer seam: metadata names BOTH routes and the fallback category so
        // the error footer can name each route's own reason.
        expect(result.result?.metadata?.providerUsed).toBe(AIProvider.ZaiCoding);
        expect(result.result?.metadata?.fallbackProviderAttempted).toBe('openrouter');
        expect(result.result?.metadata?.fallbackFailureCategory).toBe(ApiErrorCategory.RATE_LIMIT);
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(2);
      });

      it('should NOT trigger fallback retry when wasAutoPromoted is false (non-promoted requests)', async () => {
        // Plain OpenRouter request fails — no auto-promotion in the chain, so
        // no fallback to attempt. Fails at first call, propagates normally.
        const plainAuth: ResolvedAuth = {
          apiKey: 'sk-or-key',
          provider: AIProvider.OpenRouter,
          isGuestMode: false,
          providerRoutingOptOut: false,
          keyProvenance: 'user',
          effectiveTier: 'paid',
          audioProviderKeys: new Map(),
          // wasAutoPromoted absent / undefined
        };

        vi.mocked(mockRAGService.generateResponse).mockRejectedValueOnce(
          new Error('OpenRouter timeout')
        );

        const context: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: plainAuth,
          preparedContext: basePreparedContext,
        };

        const result = await step.process(context);

        expect(result.result?.success).toBe(false);
        expect(result.result?.error).toBe('OpenRouter timeout');
        // No fallback was attempted, so the footer fallback fields must stay absent.
        expect(result.result?.metadata?.fallbackProviderAttempted).toBeUndefined();
        expect(result.result?.metadata?.fallbackFailureCategory).toBeUndefined();
        // Only ONE call — no retry was attempted because wasAutoPromoted is falsy
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(1);
      });

      describe('Failed footer seam: worker result -> generation schema -> buildFooterLines', () => {
        function renderFailedLineFromResult(rawResult: unknown): string {
          const parsed = llmGenerationResultSchema.parse(rawResult);
          const lines = buildFooterLines({
            modelUsed: parsed.metadata?.modelUsed,
            providerUsed: parsed.metadata?.providerUsed,
            fallbackProviderAttempted: parsed.metadata?.fallbackProviderAttempted,
            fallbackFailureCategory: parsed.metadata?.fallbackFailureCategory,
            failure:
              parsed.errorInfo !== undefined
                ? {
                    category: parsed.errorInfo.category,
                    referenceId: parsed.errorInfo.referenceId,
                  }
                : undefined,
          });
          return lines[1] ?? '';
        }

        function buildSeamQuotaDeps(): QuotaFallbackDeps {
          return {
            configResolver: {
              getGlobalDefaultConfig: vi.fn().mockResolvedValue({
                model: 'paid/fallback-model',
                provider: 'openrouter',
              }),
              getFreeDefaultConfig: vi.fn().mockResolvedValue(null),
            } as unknown as LlmConfigResolver,
            caches: {
              creditExhaustion: {
                isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
              },
              keyInvalid: {
                isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
              },
              rateLimit: {
                isRateLimited: vi.fn().mockResolvedValue({ rateLimited: false }),
              },
              catalogPresence: vi.fn().mockResolvedValue(true),
            } as unknown as QuotaFallbackDeps['caches'],
            resolveSystemKey: vi.fn().mockResolvedValue('test-system-key'),
            resolveUserOpenRouterKey: vi.fn().mockResolvedValue('test-or-key'),
          };
        }

        it('renders "Failed: z.ai rate limited, OpenRouter out of credit" when z.ai rate-limits and OpenRouter is out of credits', async () => {
          vi.mocked(mockRAGService.generateResponse)
            .mockRejectedValueOnce(new Error('429 Too Many Requests: rate limit exceeded'))
            .mockRejectedValueOnce(
              Object.assign(new Error('402 Insufficient credits'), { status: 402 })
            );

          const out = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: promotedConfig,
            auth: promotedAuth,
            preparedContext: basePreparedContext,
          });

          const refId = out.result?.errorInfo?.referenceId ?? '';
          expect(renderFailedLineFromResult(out.result)).toBe(
            `Failed: z.ai rate limited, OpenRouter out of credit · ref ${refId}`
          );
        });

        it('renders "Failed: rate limited on z.ai and OpenRouter" when both routes fail for the same reason', async () => {
          vi.mocked(mockRAGService.generateResponse)
            .mockRejectedValueOnce(new Error('429 Too Many Requests: rate limit exceeded'))
            .mockRejectedValueOnce(new Error('429 Too Many Requests: rate limit exceeded'));

          const out = await step.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: promotedConfig,
            auth: promotedAuth,
            preparedContext: basePreparedContext,
          });

          const refId = out.result?.errorInfo?.referenceId ?? '';
          expect(renderFailedLineFromResult(out.result)).toBe(
            `Failed: rate limited on z.ai and OpenRouter · ref ${refId}`
          );
        });

        it('renders "Failed: rate limited, both models" when an OpenRouter-only primary and its OpenRouter quota fallback both fail', async () => {
          const prisma = {
            user: { findUnique: mockUserFindUniqueForDiagnostic() },
            llmDiagnosticLog: { create: vi.fn().mockResolvedValue(undefined) },
          } as unknown as PrismaClient;
          const stepWithQuota = new GenerationStep(
            mockRAGService,
            prisma,
            undefined,
            buildSeamQuotaDeps()
          );
          const openRouterAuth: ResolvedAuth = {
            apiKey: 'test-or-key',
            provider: AIProvider.OpenRouter,
            isGuestMode: false,
            providerRoutingOptOut: false,
            keyProvenance: 'user',
            effectiveTier: 'paid',
            audioProviderKeys: new Map(),
          };
          vi.mocked(mockRAGService.generateResponse)
            .mockRejectedValueOnce(new Error('429 Too Many Requests: rate limit exceeded'))
            .mockRejectedValueOnce(
              Object.assign(new Error('402 Insufficient credits'), { status: 402 })
            );

          const out = await stepWithQuota.process({
            job: createMockJob(),
            startTime: Date.now(),
            config: baseConfig,
            auth: openRouterAuth,
            preparedContext: basePreparedContext,
          });

          const refId = out.result?.errorInfo?.referenceId ?? '';
          expect(renderFailedLineFromResult(out.result)).toBe(
            `Failed: rate limited, both models · ref ${refId}`
          );
        });
      });

      it('hands the reactive tier the primary AND the swap-fallback route when auto-promoted', async () => {
        quotaFallbackAttemptedRoutesSpy.mockClear();
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'ok',
          retrievedMemories: 0,
          tokensIn: 1,
          tokensOut: 1,
          modelUsed: 'glm-5.1',
        } as RAGResponse);

        await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: promotedConfig,
          auth: promotedAuth,
          preparedContext: basePreparedContext,
        });

        expect(quotaFallbackAttemptedRoutesSpy).toHaveBeenCalledWith([
          { provider: AIProvider.ZaiCoding, model: 'glm-5.1' },
          { provider: 'openrouter', model: 'z-ai/glm-5.1' },
        ] satisfies AttemptedRoute[]);
      });

      it('hands the reactive tier only the primary route when the request was not auto-promoted', async () => {
        quotaFallbackAttemptedRoutesSpy.mockClear();
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'ok',
          retrievedMemories: 0,
          tokensIn: 1,
          tokensOut: 1,
          modelUsed: 'x',
        } as RAGResponse);

        await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          // A fallback present on auth must not count when nothing was promoted.
          auth: {
            apiKey: 'sk-or-key',
            provider: AIProvider.OpenRouter,
            isGuestMode: false,
            providerRoutingOptOut: false,
            keyProvenance: 'user',
            effectiveTier: 'paid',
            audioProviderKeys: new Map(),
            fallback: promotedAuth.fallback,
          },
          preparedContext: basePreparedContext,
        });

        expect(quotaFallbackAttemptedRoutesSpy).toHaveBeenCalledWith([
          {
            provider: AIProvider.OpenRouter,
            model: baseConfig.effectivePersonality.model,
          },
        ] satisfies AttemptedRoute[]);
      });

      it('the served fallback provider reaches the success-path diagnostic row (GenerationStep → persistSuccessDiagnostic, in order)', async () => {
        const create = vi.fn().mockResolvedValue(undefined);
        const prisma = {
          user: { findUnique: mockUserFindUniqueForDiagnostic() },
          llmDiagnosticLog: { create },
        } as unknown as PrismaClient;
        const localStep = new GenerationStep(mockRAGService, prisma);

        vi.mocked(mockRAGService.generateResponse)
          .mockRejectedValueOnce(new Error('z.ai 404: model not found'))
          .mockResolvedValueOnce({
            content: 'rescued',
            retrievedMemories: 0,
            tokensIn: 1,
            tokensOut: 1,
            modelUsed: 'z-ai/glm-5.1',
          } as RAGResponse);

        // Precondition: the auth-resolved provider is the ORIGINAL route —
        // the served fallback provider must diverge from it for this
        // sequencing test to mean anything.
        expect(promotedAuth.provider).toBe(AIProvider.ZaiCoding);

        const inputContext: GenerationContext = {
          job: createMockJob(),
          startTime: Date.now(),
          config: promotedConfig,
          auth: promotedAuth,
          preparedContext: basePreparedContext,
        };

        const out = await localStep.process(inputContext);

        expect(out.result?.success).toBe(true);
        expect(out.result?.metadata?.providerUsed).toBe(AIProvider.OpenRouter);

        persistSuccessDiagnostic(prisma, out);

        await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
        expect(create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            provider: AIProvider.OpenRouter,
            model: 'z-ai/glm-5.1',
          }),
        });
      });
    });

    describe('coalesced skipped-author deferred memory storage', () => {
      it('stores one deferred memory interaction per skipped message alongside the primary author, and isolates per-item errors', async () => {
        const primaryDeferred = {
          contentForEmbedding: 'survivor trigger',
          responseContent: 'Coalesced reply',
          personaId: 'persona-survivor',
        };
        const skipped1 = {
          messageId: 'msg-skip-1',
          authorId: 'user-skip-1',
          deferredData: {
            contentForEmbedding: 'skipped 1 text',
            responseContent: 'Coalesced reply',
            personaId: 'persona-skip-1',
          },
        };
        const skipped2 = {
          messageId: 'msg-skip-2',
          authorId: 'user-skip-2',
          deferredData: {
            contentForEmbedding: 'skipped 2 text',
            responseContent: 'Coalesced reply',
            personaId: 'persona-skip-2',
          },
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Coalesced reply',
          retrievedMemories: 1,
          tokensIn: 50,
          tokensOut: 25,
          incognitoModeActive: false,
          deferredMemoryData: primaryDeferred,
          skippedDeferredMemories: [skipped1, skipped2],
        });

        // First skipped store throws; second skipped store must still execute and job must succeed
        vi.mocked(mockRAGService.storeDeferredMemory)
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('DB write hiccup on skipped 1'))
          .mockResolvedValueOnce(null);

        const jobData = createValidJobData();
        jobData.context.triggerMessageId = 'msg-survivor';
        jobData.context.skippedMessages = [
          { messageId: 'msg-skip-1', authorId: 'user-skip-1' },
          { messageId: 'msg-skip-2', authorId: 'user-skip-2' },
        ];

        const out = await step.process({
          job: createMockJob(jobData),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(out.result?.success).toBe(true);
        expect(mockRAGService.storeDeferredMemory).toHaveBeenCalledTimes(3);
        expect(mockRAGService.storeDeferredMemory).toHaveBeenNthCalledWith(
          1,
          baseConfig.effectivePersonality,
          expect.objectContaining({
            userId: jobData.context.userId,
            triggerMessageId: 'msg-survivor',
          }),
          primaryDeferred
        );
        expect(mockRAGService.storeDeferredMemory).toHaveBeenNthCalledWith(
          2,
          baseConfig.effectivePersonality,
          expect.objectContaining({
            userId: 'user-skip-1',
            triggerMessageId: 'msg-skip-1',
          }),
          skipped1.deferredData
        );
        expect(mockRAGService.storeDeferredMemory).toHaveBeenNthCalledWith(
          3,
          baseConfig.effectivePersonality,
          expect.objectContaining({
            userId: 'user-skip-2',
            triggerMessageId: 'msg-skip-2',
          }),
          skipped2.deferredData
        );
      });

      it('stores non-incognito skipped-author deferred memories even when the primary author is in incognito', async () => {
        const skippedPublic = {
          messageId: 'msg-skip-public',
          authorId: 'user-skip-public',
          deferredData: {
            contentForEmbedding: 'public skipped text',
            responseContent: 'Coalesced reply',
            personaId: 'persona-skip-public',
          },
        };

        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Coalesced reply',
          retrievedMemories: 0,
          tokensIn: 40,
          tokensOut: 20,
          incognitoModeActive: true,
          deferredMemoryData: undefined,
          skippedDeferredMemories: [skippedPublic],
        });

        const out = await step.process({
          job: createMockJob(),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(out.result?.success).toBe(true);
        expect(mockRAGService.storeDeferredMemory).toHaveBeenCalledTimes(1);
        expect(mockRAGService.storeDeferredMemory).toHaveBeenCalledWith(
          baseConfig.effectivePersonality,
          expect.objectContaining({
            userId: 'user-skip-public',
            triggerMessageId: 'msg-skip-public',
          }),
          skippedPublic.deferredData
        );
      });
    });

    describe('preset change notices', () => {
      it('spreads loaded preset notices onto success metadata only', async () => {
        const prisma = {
          user: {
            findUnique: vi
              .fn()
              .mockResolvedValue({ defaultLlmConfigId: 'cfg-1', defaultVisionConfigId: null }),
          },
          llmDiagnosticLog: { create: vi.fn().mockResolvedValue(undefined) },
          presetChangeNotice: {
            findMany: vi.fn().mockResolvedValue([
              {
                id: '11111111-1111-4111-8111-111111111111',
                llmConfigId: 'cfg-1',
                presetName: 'Storyteller',
                changeKind: 'updated',
                createdAt: new Date('2026-12-25T12:00:00Z'),
                llmConfig: { isGlobal: true },
              },
            ]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          },
          userPersonalityConfig: { findMany: vi.fn().mockResolvedValue([]) },
          personalityDefaultConfig: { findMany: vi.fn().mockResolvedValue([]) },
          personalityVisionDefaultConfig: { findMany: vi.fn().mockResolvedValue([]) },
        } as unknown as PrismaClient;

        const localStep = new GenerationStep(mockRAGService, prisma);
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Hello!',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          modelUsed: 'anthropic/claude-sonnet-4',
        });

        const jobData = createValidJobData();
        jobData.context.userInternalId = 'user-internal-1';

        const out = await localStep.process({
          job: createMockJob(jobData),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(out.result?.success).toBe(true);
        expect(out.result?.metadata?.presetNotices).toEqual([
          { presetName: 'Storyteller', changeKind: 'updated' },
        ]);
        expect(out.result?.metadata?.presetNoticeIds).toEqual([
          '11111111-1111-4111-8111-111111111111',
        ]);
      });

      it('still yields a successful reply when the notice lookup rejects', async () => {
        const prisma = {
          user: { findUnique: mockUserFindUniqueForDiagnostic() },
          llmDiagnosticLog: { create: vi.fn().mockResolvedValue(undefined) },
          presetChangeNotice: {
            findMany: vi.fn().mockRejectedValue(new Error('db timeout')),
          },
        } as unknown as PrismaClient;

        const localStep = new GenerationStep(mockRAGService, prisma);
        vi.mocked(mockRAGService.generateResponse).mockResolvedValueOnce({
          content: 'Reply still delivered.',
          retrievedMemories: 0,
          tokensIn: 10,
          tokensOut: 5,
          modelUsed: 'anthropic/claude-sonnet-4',
        });

        const jobData = createValidJobData();
        jobData.context.userInternalId = 'user-internal-1';

        const out = await localStep.process({
          job: createMockJob(jobData),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(out.result?.success).toBe(true);
        expect(out.result?.content).toBe('Reply still delivered.');
        expect(out.result?.metadata?.presetNotices).toBeUndefined();
        expect(out.result?.metadata?.presetNoticeIds).toBeUndefined();
      });

      it('does not load or attach preset notices on failure results', async () => {
        const findMany = vi.fn().mockResolvedValue([]);
        const prisma = {
          user: { findUnique: mockUserFindUniqueForDiagnostic() },
          llmDiagnosticLog: { create: vi.fn().mockResolvedValue(undefined) },
          presetChangeNotice: { findMany },
        } as unknown as PrismaClient;

        const localStep = new GenerationStep(mockRAGService, prisma);
        vi.mocked(mockRAGService.generateResponse).mockRejectedValueOnce(
          new Error('upstream down')
        );

        const jobData = createValidJobData();
        jobData.context.userInternalId = 'user-internal-1';

        const out = await localStep.process({
          job: createMockJob(jobData),
          startTime: Date.now(),
          config: baseConfig,
          auth: baseAuth,
          preparedContext: basePreparedContext,
        });

        expect(out.result?.success).toBe(false);
        expect(findMany).not.toHaveBeenCalled();
        expect(out.result?.metadata?.presetNotices).toBeUndefined();
        expect(out.result?.metadata?.presetNoticeIds).toBeUndefined();
      });
    });
  });
});
