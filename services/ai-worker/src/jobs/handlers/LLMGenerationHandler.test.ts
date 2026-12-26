/**
 * Tests for LLM Generation Handler
 *
 * Tests the LLM generation job processing including:
 * - Job validation
 * - Dependency processing (audio transcriptions, image descriptions)
 * - Response generation via RAG service
 * - BYOK API key resolution
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import {
  ApiErrorCategory,
  ApiErrorType,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { undecryptableApiKeyMessage } from '@tzurot/common-types/utils/providerDisplayName';
import { JobType, JobStatus, REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import {
  HARDCODED_CONFIG_DEFAULTS,
  type ConfigOverrideSource,
  type ResolvedConfigOverrides,
} from '@tzurot/common-types/schemas/api/configOverrides';
import type { ConfigCascadeResolver } from '@tzurot/config-resolver';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { LLMGenerationHandler } from './LLMGenerationHandler.js';
import { DownloadAttachmentsStep } from './pipeline/steps/DownloadAttachmentsStep.js';
import { DependencyStep } from './pipeline/steps/DependencyStep.js';
import {
  ApiKeyLookupError,
  EncryptionMisconfiguredError,
  UndecryptableApiKeyError,
  type ApiKeyResolver,
  type ApiKeyResolutionResult,
} from '../../services/ApiKeyResolver.js';

// Mock the redis module (dynamic import)
vi.mock('../../redis.js', () => ({
  redisService: {
    getJobResult: vi.fn(),
  },
  // Doom-cache singletons consumed by the quota-fallback wiring. Default to
  // "everything viable" so existing generation tests are unaffected.
  creditExhaustionCache: {
    isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
    markCreditExhausted: vi.fn(),
    clearCreditExhausted: vi.fn(),
  },
  keyInvalidCache: {
    isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
    markKeyInvalid: vi.fn(),
    clearKeyInvalid: vi.fn(),
  },
  rateLimitCache: {
    isRateLimited: vi.fn().mockResolvedValue({ rateLimited: false }),
    markRateLimited: vi.fn(),
  },
  // Free-tier fair-share quota — default to "allowed" so existing generation
  // tests (guest + fallback paths) are unaffected by the pre-flight meter.
  freeTierRequestQuota: {
    tryConsume: vi.fn().mockResolvedValue({ allowed: true, reason: 'ok' }),
  },
  // z.ai free-tier piggyback singletons — default to "disabled" so existing
  // generation tests never take the upgrade path.
  zaiFreeTierAdmission: {
    admit: vi.fn().mockResolvedValue({ admitted: false, reason: 'disabled' }),
    systemKey: vi.fn().mockReturnValue(undefined),
    isEnabled: vi.fn().mockReturnValue(false),
  },
  zaiFreeTierFailureReactor: vi.fn().mockResolvedValue(undefined),
  // Catalog presence probe wired into QuotaFallbackCaches. Default to "listed"
  // (true) so existing generation tests never trip the catalog-absent veto.
  checkModelListedInCatalog: vi.fn().mockResolvedValue(true),
}));

// Mock conversationUtils
vi.mock('../utils/conversationUtils.js', () => ({
  extractParticipants: vi.fn(),
  convertConversationHistory: vi.fn(),
}));

// Mock the diagnostic-storage side-effect so we can assert which code paths
// trigger persistence without exercising real Prisma writes. Both
// GenerationStep (inline error-path stores) and LLMGenerationHandler
// (post-pipeline success-path store) import from this module, so the spy
// observes both call sites and the test counts which fired.
vi.mock('./pipeline/steps/diagnosticStorage.js', () => ({
  storeDiagnosticLog: vi.fn(),
}));

// ContextStep is unit-tested separately (ContextStep.test.ts). Here it's stubbed
// to a pass-through that produces an empty preparedContext, so this handler test
// exercises orchestration (deps, RAG, response shaping) rather than the
// envelope-assembly internals — and the legacy-shaped fixture jobs don't need to
// satisfy the kind:'envelope' contract the real step now enforces.
vi.mock('./pipeline/steps/ContextStep.js', () => ({
  ContextStep: class {
    readonly name = 'ContextPreparation';
    process(context: GenerationContext): Promise<GenerationContext> {
      return Promise.resolve({
        ...context,
        preparedContext: {
          conversationHistory: [],
          rawConversationHistory: [],
          oldestHistoryTimestamp: undefined,
          participants: [],
          crossChannelHistory: undefined,
        },
      });
    }
  },
}));

// Import mocked modules
import { redisService } from '../../redis.js';
import { extractParticipants, convertConversationHistory } from '../utils/conversationUtils.js';
import { storeDiagnosticLog } from './pipeline/steps/diagnosticStorage.js';
import { persistSuccessDiagnostic } from './pipeline/steps/successDiagnostic.js';
import type { GenerationContext } from './pipeline/types.js';

// Get mocked functions
const mockGetJobResult = vi.mocked(redisService.getJobResult);
const mockExtractParticipants = vi.mocked(extractParticipants);
const mockConvertConversationHistory = vi.mocked(convertConversationHistory);
const mockStoreDiagnosticLog = vi.mocked(storeDiagnosticLog);

// Mock RAG service
function createMockRAGService() {
  return {
    generateResponse: vi.fn(),
  };
}

// Injected into the handler. The pipeline's Prisma-backed children store it at
// construction but never touch it here — ContextStep is stubbed and
// diagnosticStorage is mocked, so the placeholder is sufficient.
const mockPrisma = {} as unknown as PrismaClient;

// Mock ApiKeyResolver
function createMockApiKeyResolver() {
  return {
    resolveApiKey: vi.fn(),
    resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
    invalidateUserCache: vi.fn(),
    clearCache: vi.fn(),
  } as unknown as ApiKeyResolver;
}

/**
 * Test personality with all required fields per loadedPersonalitySchema
 */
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
};

// Create minimal valid job data
function createValidJobData(overrides?: Partial<LLMGenerationJobData>): LLMGenerationJobData {
  return {
    requestId: 'test-req-001',
    jobType: JobType.LLMGeneration,
    personality: TEST_PERSONALITY,
    message: 'Hello, how are you?',
    context: {
      kind: 'envelope',
      rawAssemblyInputs: { rawMessageContent: 'hello' },
      userId: 'user-456',
      userName: 'TestUser',
      channelId: 'channel-789',
      serverId: 'server-012',
      sessionId: 'session-xyz',
    },
    responseDestination: {
      type: 'discord',
      channelId: 'channel-789',
    },
    ...overrides,
  };
}

describe('LLMGenerationHandler', () => {
  let handler: LLMGenerationHandler;
  let mockRAGService: ReturnType<typeof createMockRAGService>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockRAGService = createMockRAGService();
    handler = new LLMGenerationHandler(mockRAGService as any, mockPrisma);

    // Default mock implementations
    mockExtractParticipants.mockReturnValue([]);
    mockConvertConversationHistory.mockReturnValue([]);
    mockRAGService.generateResponse.mockResolvedValue({
      content: 'Hello! I am doing well, thank you for asking.',
      retrievedMemories: 0,
      tokensIn: 100,
      tokensOut: 50,
      modelUsed: 'anthropic/claude-sonnet-4',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('processJob', () => {
    describe('job validation', () => {
      it('should process valid job data successfully', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-001', data: jobData } as Job<LLMGenerationJobData>;

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);
        expect(result.requestId).toBe('test-req-001');
        expect(result.content).toBe('Hello! I am doing well, thank you for asking.');
      });

      it('should reject job with missing required fields', async () => {
        const invalidJobData = {
          requestId: 'test-req-invalid',
          // Missing jobType, personality, message, context, etc.
        } as any;
        const job = { id: 'job-invalid', data: invalidJobData } as Job<LLMGenerationJobData>;

        await expect(handler.processJob(job)).rejects.toThrow(
          'LLM generation job validation failed'
        );
      });

      it('should reject job with invalid personality structure', async () => {
        const invalidJobData = createValidJobData({
          personality: {
            name: 'Test',
            // Missing required fields like id, systemPrompt, model, etc.
          } as any,
        });
        const job = {
          id: 'job-invalid-personality',
          data: invalidJobData,
        } as Job<LLMGenerationJobData>;

        await expect(handler.processJob(job)).rejects.toThrow(
          'LLM generation job validation failed'
        );
      });
    });

    describe('without dependencies', () => {
      it('should generate response without processing dependencies', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-no-deps', data: jobData } as Job<LLMGenerationJobData>;

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);
        expect(mockGetJobResult).not.toHaveBeenCalled();
        expect(mockRAGService.generateResponse).toHaveBeenCalledTimes(1);
      });

      it('should include metadata in successful response', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-metadata', data: jobData } as Job<LLMGenerationJobData>;

        const result = await handler.processJob(job);

        expect(result.metadata).toBeDefined();
        expect(result.metadata?.retrievedMemories).toBe(0);
        expect(result.metadata?.tokensIn).toBe(100);
        expect(result.metadata?.tokensOut).toBe(50);
        expect(result.metadata?.modelUsed).toBe('anthropic/claude-sonnet-4');
        expect(result.metadata?.processingTimeMs).toBeGreaterThanOrEqual(0);
      });
    });

    describe('with dependencies', () => {
      it('should process audio transcription dependencies', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'audio-job-001',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}audio-001`,
            },
          ],
        });
        const job = { id: 'job-audio-dep', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValue({
          success: true,
          content: 'This is the transcribed audio content.',
        });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);
        expect(mockGetJobResult).toHaveBeenCalledWith('audio-001');
        // Audio transcriptions are currently stored but not yet passed through
        // (unlike images which get converted to ProcessedAttachment[])
        // This test verifies the Redis fetch works correctly
      });

      it('should process image description dependencies', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'image-job-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}image-001`,
            },
          ],
        });
        const job = { id: 'job-image-dep', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValue({
          success: true,
          descriptions: [
            { url: 'https://example.com/img1.png', description: 'A scenic mountain landscape.' },
          ],
        });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);
        expect(mockGetJobResult).toHaveBeenCalledWith('image-001');

        // Verify preprocessedAttachments are passed to RAG service (avoiding duplicate vision calls)
        const ragCall = mockRAGService.generateResponse.mock.calls[0];
        const context = ragCall[2]; // Third argument is context
        expect(context.preprocessedAttachments).toBeDefined();
        expect(context.preprocessedAttachments).toHaveLength(1);
        expect(context.preprocessedAttachments[0].description).toBe('A scenic mountain landscape.');
        expect(context.preprocessedAttachments[0].originalUrl).toBe('https://example.com/img1.png');
      });

      it('should handle multiple dependencies', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'audio-job-001',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}audio-001`,
            },
            {
              jobId: 'image-job-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}image-001`,
            },
          ],
        });
        const job = { id: 'job-multi-dep', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult
          .mockResolvedValueOnce({
            success: true,
            content: 'Audio transcript here.',
            attachmentUrl: 'https://example.com/audio.ogg',
            attachmentName: 'audio.ogg',
          })
          .mockResolvedValueOnce({
            success: true,
            descriptions: [
              { url: 'https://example.com/img.png', description: 'Image description here.' },
            ],
          });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);
        expect(mockGetJobResult).toHaveBeenCalledTimes(2);

        // Verify preprocessedAttachments contains both image and audio
        const ragCall = mockRAGService.generateResponse.mock.calls[0];
        const context = ragCall[2];
        expect(context.preprocessedAttachments).toBeDefined();
        expect(context.preprocessedAttachments).toHaveLength(2);
        // Image comes first in the array, then audio
        expect(context.preprocessedAttachments[0].description).toBe('Image description here.');
        expect(context.preprocessedAttachments[0].type).toBe('image');
        expect(context.preprocessedAttachments[1].description).toBe('Audio transcript here.');
        expect(context.preprocessedAttachments[1].type).toBe('audio');
      });

      it('should handle failed dependency gracefully', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'audio-job-failed',
              type: JobType.AudioTranscription,
              status: JobStatus.Failed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}audio-failed`,
            },
          ],
        });
        const job = { id: 'job-failed-dep', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValue({
          success: false,
          error: 'Transcription failed',
        });

        const result = await handler.processJob(job);

        // Should still succeed, just without the transcription
        expect(result.success).toBe(true);
        expect(job.data.__preprocessedAttachments).toBeUndefined();
      });

      it('should handle Redis fetch error gracefully', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'audio-job-redis-error',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}audio-error`,
            },
          ],
        });
        const job = { id: 'job-redis-error', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockRejectedValue(new Error('Redis connection failed'));

        const result = await handler.processJob(job);

        // Should still succeed, just without the transcription
        expect(result.success).toBe(true);
        expect(job.data.__preprocessedAttachments).toBeUndefined();
      });

      it('should use jobId as key when resultKey is missing', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'audio-job-no-resultkey',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              // No resultKey provided
            },
          ],
        });
        const job = { id: 'job-no-resultkey', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValue({
          success: true,
          content: 'Transcribed content.',
        });

        await handler.processJob(job);

        expect(mockGetJobResult).toHaveBeenCalledWith('audio-job-no-resultkey');
      });
    });

    describe('referenced message attachment routing', () => {
      it('should route image with sourceReferenceNumber to referenceAttachments', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'ref-image-job-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}ref-image-001`,
            },
          ],
        });
        const job = { id: 'job-ref-image', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValue({
          success: true,
          descriptions: [
            {
              url: 'https://example.com/ref-img.png',
              description: 'Referenced image description.',
            },
          ],
          sourceReferenceNumber: 1, // This indicates it's from referenced message 1
        });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);

        // Verify it went to preprocessedReferenceAttachments, NOT preprocessedAttachments
        const ragCall = mockRAGService.generateResponse.mock.calls[0];
        const context = ragCall[2];

        // Direct attachments should be empty/undefined
        expect(context.preprocessedAttachments).toBeUndefined();

        // Referenced attachments should have the image
        expect(context.preprocessedReferenceAttachments).toBeDefined();
        expect(context.preprocessedReferenceAttachments[1]).toBeDefined();
        expect(context.preprocessedReferenceAttachments[1]).toHaveLength(1);
        expect(context.preprocessedReferenceAttachments[1][0].description).toBe(
          'Referenced image description.'
        );
      });

      it('should route audio with sourceReferenceNumber to referenceAttachments', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'ref-audio-job-001',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}ref-audio-001`,
            },
          ],
        });
        const job = { id: 'job-ref-audio', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValue({
          success: true,
          content: 'Referenced audio transcription.',
          attachmentUrl: 'https://example.com/ref-audio.ogg',
          attachmentName: 'ref-audio.ogg',
          sourceReferenceNumber: 2, // From referenced message 2
        });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);

        const ragCall = mockRAGService.generateResponse.mock.calls[0];
        const context = ragCall[2];

        // Direct attachments should be empty/undefined
        expect(context.preprocessedAttachments).toBeUndefined();

        // Referenced attachments should have the audio
        expect(context.preprocessedReferenceAttachments).toBeDefined();
        expect(context.preprocessedReferenceAttachments[2]).toBeDefined();
        expect(context.preprocessedReferenceAttachments[2]).toHaveLength(1);
        expect(context.preprocessedReferenceAttachments[2][0].description).toBe(
          'Referenced audio transcription.'
        );
        expect(context.preprocessedReferenceAttachments[2][0].type).toBe('audio');
      });

      it('should route mixed direct and referenced attachments to correct destinations', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'direct-image-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}direct-image`,
            },
            {
              jobId: 'ref-image-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}ref-image`,
            },
            {
              jobId: 'direct-audio-001',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}direct-audio`,
            },
            {
              jobId: 'ref-audio-001',
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}ref-audio`,
            },
          ],
        });
        const job = { id: 'job-mixed-routing', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult
          // Direct image (no sourceReferenceNumber)
          .mockResolvedValueOnce({
            success: true,
            descriptions: [{ url: 'https://example.com/direct.png', description: 'Direct image.' }],
          })
          // Referenced image (sourceReferenceNumber: 1)
          .mockResolvedValueOnce({
            success: true,
            descriptions: [
              { url: 'https://example.com/ref.png', description: 'Referenced image.' },
            ],
            sourceReferenceNumber: 1,
          })
          // Direct audio (no sourceReferenceNumber)
          .mockResolvedValueOnce({
            success: true,
            content: 'Direct audio.',
            attachmentUrl: 'https://example.com/direct.ogg',
            attachmentName: 'direct.ogg',
          })
          // Referenced audio (sourceReferenceNumber: 1)
          .mockResolvedValueOnce({
            success: true,
            content: 'Referenced audio.',
            attachmentUrl: 'https://example.com/ref.ogg',
            attachmentName: 'ref.ogg',
            sourceReferenceNumber: 1,
          });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);

        const ragCall = mockRAGService.generateResponse.mock.calls[0];
        const context = ragCall[2];

        // Direct attachments should have 2 items (image + audio)
        expect(context.preprocessedAttachments).toBeDefined();
        expect(context.preprocessedAttachments).toHaveLength(2);
        expect(context.preprocessedAttachments[0].description).toBe('Direct image.');
        expect(context.preprocessedAttachments[1].description).toBe('Direct audio.');

        // Referenced attachments should have 2 items under reference 1
        expect(context.preprocessedReferenceAttachments).toBeDefined();
        expect(context.preprocessedReferenceAttachments[1]).toHaveLength(2);
        expect(context.preprocessedReferenceAttachments[1][0].description).toBe(
          'Referenced image.'
        );
        expect(context.preprocessedReferenceAttachments[1][1].description).toBe(
          'Referenced audio.'
        );
      });

      it('should handle multiple reference numbers correctly', async () => {
        const jobData = createValidJobData({
          dependencies: [
            {
              jobId: 'ref1-image',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}ref1-img`,
            },
            {
              jobId: 'ref2-image',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}ref2-img`,
            },
          ],
        });
        const job = { id: 'job-multi-refs', data: jobData } as Job<LLMGenerationJobData>;

        mockGetJobResult
          .mockResolvedValueOnce({
            success: true,
            descriptions: [{ url: 'https://example.com/ref1.png', description: 'Ref 1 image.' }],
            sourceReferenceNumber: 1,
          })
          .mockResolvedValueOnce({
            success: true,
            descriptions: [{ url: 'https://example.com/ref2.png', description: 'Ref 2 image.' }],
            sourceReferenceNumber: 2,
          });

        const result = await handler.processJob(job);

        expect(result.success).toBe(true);

        const ragCall = mockRAGService.generateResponse.mock.calls[0];
        const context = ragCall[2];

        // Should have separate entries for each reference number
        expect(context.preprocessedReferenceAttachments).toBeDefined();
        expect(context.preprocessedReferenceAttachments[1]).toHaveLength(1);
        expect(context.preprocessedReferenceAttachments[1][0].description).toBe('Ref 1 image.');
        expect(context.preprocessedReferenceAttachments[2]).toHaveLength(1);
        expect(context.preprocessedReferenceAttachments[2][0].description).toBe('Ref 2 image.');
      });
    });

    describe('RAG service integration', () => {
      it('should pass correct parameters to RAG service', async () => {
        const jobData = createValidJobData({
          context: {
            kind: 'envelope',
            rawAssemblyInputs: { rawMessageContent: 'hello' },
            userId: 'user-456',
            userName: 'TestUser',
            channelId: 'channel-789',
            serverId: 'server-012',
            sessionId: 'session-xyz',
          },
        });
        const job = { id: 'job-rag', data: jobData } as Job<LLMGenerationJobData>;

        mockExtractParticipants.mockReturnValue([
          { personaId: 'user-456', personaName: 'TestUser', isActive: true },
        ]);

        await handler.processJob(job);

        expect(mockRAGService.generateResponse).toHaveBeenCalledWith(
          jobData.personality,
          jobData.message,
          expect.objectContaining({
            userId: 'user-456',
            userName: 'TestUser',
            channelId: 'channel-789',
            serverId: 'server-012',
            sessionId: 'session-xyz',
          }),
          expect.objectContaining({
            userApiKey: undefined,
            isGuestMode: false, // no ApiKeyResolver provided, defaults to false
          })
        );
      });

      it('should resolve and pass API key from ApiKeyResolver (BYOK)', async () => {
        // Create handler with mock ApiKeyResolver
        const mockApiKeyResolver = createMockApiKeyResolver();
        const handlerWithResolver = new LLMGenerationHandler(
          mockRAGService as any,
          mockPrisma,
          mockApiKeyResolver
        );

        // Configure mock to return a user's API key (BYOK user = not guest mode)
        vi.mocked(mockApiKeyResolver.resolveApiKey).mockResolvedValue({
          apiKey: 'user-resolved-key-from-db',
          source: 'user',
          provider: AIProvider.OpenRouter,
          userId: 'user-456',
          isGuestMode: false,
        } as ApiKeyResolutionResult);

        const jobData = createValidJobData();
        const job = { id: 'job-user-key', data: jobData } as Job<LLMGenerationJobData>;

        await handlerWithResolver.processJob(job);

        // Verify ApiKeyResolver was called with correct userId and provider
        expect(mockApiKeyResolver.resolveApiKey).toHaveBeenCalledWith(
          'user-456', // userId from context
          AIProvider.OpenRouter
        );

        // Verify the resolved key is passed to RAG service
        expect(mockRAGService.generateResponse).toHaveBeenCalledWith(
          expect.any(Object),
          expect.any(String),
          expect.any(Object),
          expect.objectContaining({
            userApiKey: 'user-resolved-key-from-db',
            isGuestMode: false, // BYOK user has their own key
          })
        );
      });

      it('should fall back to undefined key when ApiKeyResolver fails', async () => {
        // Create handler with mock ApiKeyResolver that throws
        const mockApiKeyResolver = createMockApiKeyResolver();
        const handlerWithResolver = new LLMGenerationHandler(
          mockRAGService as any,
          mockPrisma,
          mockApiKeyResolver
        );

        // Configure mock to throw an error
        vi.mocked(mockApiKeyResolver.resolveApiKey).mockRejectedValue(
          new Error('No API key available')
        );

        const jobData = createValidJobData();
        const job = { id: 'job-fallback', data: jobData } as Job<LLMGenerationJobData>;

        await handlerWithResolver.processJob(job);

        // Verify RAG service is called with undefined key (system fallback) and guest mode
        expect(mockRAGService.generateResponse).toHaveBeenCalledWith(
          expect.any(Object),
          expect.any(String),
          expect.any(Object),
          expect.objectContaining({
            userApiKey: undefined, // no resolved key
            isGuestMode: true, // fallback to guest mode when resolution fails
          })
        );
      });
    });

    describe('error handling', () => {
      /**
       * Error Propagation Behavior:
       *
       * ValidationStep errors propagate as EXCEPTIONS (fail BullMQ job directly).
       * Post-validation errors are CAUGHT and return error results {success: false}.
       *
       * This design ensures:
       * - Malformed job data fails the job immediately (programming error)
       * - Application errors (rate limits, model unavailable) return graceful errors to users
       */

      it('should propagate validation errors as exceptions (not error results)', async () => {
        // Validation errors indicate programming errors - they should throw,
        // NOT return {success: false, error: ...}
        const invalidJobData = {
          requestId: 'test-validation-propagation',
          // Missing required fields: jobType, personality, message, context
        } as any;
        const job = {
          id: 'job-validation-exception',
          data: invalidJobData,
        } as Job<LLMGenerationJobData>;

        // Should throw exception (rejects), not return error result
        await expect(handler.processJob(job)).rejects.toThrow(
          'LLM generation job validation failed'
        );

        // Verify RAG service was never called (stopped at validation)
        expect(mockRAGService.generateResponse).not.toHaveBeenCalled();
      });

      it('should return failure result when RAG service throws', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-rag-error', data: jobData } as Job<LLMGenerationJobData>;

        mockRAGService.generateResponse.mockRejectedValue(new Error('AI provider rate limited'));

        const result = await handler.processJob(job);

        expect(result.success).toBe(false);
        expect(result.error).toBe('AI provider rate limited');
        expect(result.requestId).toBe('test-req-001');
        expect(result.metadata?.processingTimeMs).toBeGreaterThanOrEqual(0);
        // Verify error metadata includes model/config info for footer display
        // (provider is undefined when no apiKeyResolver is provided)
        expect(result.metadata?.modelUsed).toBe('anthropic/claude-sonnet-4');
        expect(result.metadata?.providerUsed).toBeUndefined();
        expect(result.metadata?.configSource).toBe('personality');
        expect(result.metadata?.isGuestMode).toBe(false);
      });

      it('should handle unknown error type', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-unknown-error', data: jobData } as Job<LLMGenerationJobData>;

        mockRAGService.generateResponse.mockRejectedValue('Some string error');

        const result = await handler.processJob(job);

        expect(result.success).toBe(false);
        expect(result.error).toBe('Unknown error');
        // Verify error metadata includes model/config info for footer display
        expect(result.metadata?.modelUsed).toBe('anthropic/claude-sonnet-4');
        expect(result.metadata?.providerUsed).toBeUndefined();
        expect(result.metadata?.configSource).toBe('personality');
        expect(result.metadata?.isGuestMode).toBe(false);
      });

      it('should classify DownloadAttachments throwing as MEDIA_NOT_FOUND on errorInfo.category', async () => {
        // Pins path (2) from the broader-coverage test below: when the
        // DownloadAttachments pipeline step throws, the handler's outer catch
        // populates errorInfo with the MEDIA_NOT_FOUND category. Without this
        // assertion at the handler level, a future refactor of the
        // currentStepName → category mapping (LLMGenerationHandler.ts:207-210)
        // could silently break the classification — the unit-level coverage
        // in DownloadAttachmentsStep.test.ts only exercises the step's own
        // throw, not the handler's classification of it.
        const jobData = createValidJobData();
        const job = { id: 'job-attachment-fail', data: jobData } as Job<LLMGenerationJobData>;

        const stepError = new Error('Failed to download attachment');
        const stepSpy = vi
          .spyOn(DownloadAttachmentsStep.prototype, 'process')
          .mockRejectedValue(stepError);

        try {
          const result = await handler.processJob(job);

          expect(result.success).toBe(false);
          expect(result.errorInfo).toBeDefined();
          expect(result.errorInfo?.category).toBe(ApiErrorCategory.MEDIA_NOT_FOUND);
          expect(result.errorInfo?.technicalMessage).toContain('Failed to download attachment');
        } finally {
          stepSpy.mockRestore();
        }
      });

      it('carries context.configOverrides.footerStyle on the catch-all error result metadata', async () => {
        const fields = Object.keys(
          HARDCODED_CONFIG_DEFAULTS
        ) as (keyof typeof HARDCODED_CONFIG_DEFAULTS)[];
        const sources = {} as Record<keyof typeof HARDCODED_CONFIG_DEFAULTS, ConfigOverrideSource>;
        for (const field of fields) {
          sources[field] = 'hardcoded';
        }
        const resolvedOverrides: ResolvedConfigOverrides = {
          ...HARDCODED_CONFIG_DEFAULTS,
          footerStyle: 'words',
          sources: { ...sources, footerStyle: 'user-default' },
          parentValues: { ...HARDCODED_CONFIG_DEFAULTS },
        };
        const cascadeResolver = {
          resolveOverrides: vi.fn().mockResolvedValue(resolvedOverrides),
        } as unknown as ConfigCascadeResolver;
        const handlerWithCascade = new LLMGenerationHandler(
          mockRAGService as any,
          mockPrisma,
          undefined,
          { cascadeResolver }
        );
        const job = {
          id: 'job-catchall-footer-style',
          data: createValidJobData(),
        } as Job<LLMGenerationJobData>;
        const stepSpy = vi
          .spyOn(DownloadAttachmentsStep.prototype, 'process')
          .mockRejectedValue(new Error('Failed to download attachment'));

        try {
          const result = await handlerWithCascade.processJob(job);

          expect(result.success).toBe(false);
          expect(result.metadata?.footerStyle).toBe('words');
        } finally {
          stepSpy.mockRestore();
        }
      });

      it('fails the job with the re-enter copy when the stored BYOK key is undecryptable', async () => {
        const mockApiKeyResolver = createMockApiKeyResolver();
        const handlerWithResolver = new LLMGenerationHandler(
          mockRAGService as any,
          mockPrisma,
          mockApiKeyResolver
        );
        vi.mocked(mockApiKeyResolver.resolveApiKey).mockRejectedValue(
          new UndecryptableApiKeyError(AIProvider.OpenRouter)
        );
        const job = {
          id: 'job-undecryptable-key',
          data: createValidJobData(),
        } as Job<LLMGenerationJobData>;

        const result = await handlerWithResolver.processJob(job);

        const copy = undecryptableApiKeyMessage(AIProvider.OpenRouter);
        expect(result.success).toBe(false);
        // No silent guest demotion: generation never ran on a free model.
        expect(mockRAGService.generateResponse).not.toHaveBeenCalled();
        expect(result.errorInfo).toMatchObject({
          category: ApiErrorCategory.AUTHENTICATION,
          type: ApiErrorType.PERMANENT,
          shouldRetry: false,
          userMessage: USER_ERROR_MESSAGES[ApiErrorCategory.AUTHENTICATION],
          // bot-client renders userActionMessage plainly, outside the spoiler.
          userActionMessage: copy,
        });
        // The copy would only repeat inside the spoiler.
        expect(result.errorInfo?.technicalMessage).toBeUndefined();
        expect(result.metadata?.failedStep).toBe('AuthResolution');
      });

      it('does not render a misconfigured-encryption failure as the user copy', async () => {
        const mockApiKeyResolver = createMockApiKeyResolver();
        const handlerWithResolver = new LLMGenerationHandler(
          mockRAGService as any,
          mockPrisma,
          mockApiKeyResolver
        );
        vi.mocked(mockApiKeyResolver.resolveApiKey).mockRejectedValue(
          new EncryptionMisconfiguredError({
            cause: new Error('API_KEY_ENCRYPTION_KEY environment variable is required'),
          })
        );
        const job = {
          id: 'job-encryption-misconfigured',
          data: createValidJobData(),
        } as Job<LLMGenerationJobData>;

        const result = await handlerWithResolver.processJob(job);

        expect(result.success).toBe(false);
        expect(mockRAGService.generateResponse).not.toHaveBeenCalled();
        expect(result.errorInfo?.category).toBe(ApiErrorCategory.UNKNOWN);
        expect(result.errorInfo?.technicalMessage).toContain('API_KEY_ENCRYPTION_KEY');
        expect(result.errorInfo?.technicalMessage).not.toContain("can't be read anymore");
        expect(result.errorInfo?.userActionMessage).toBeUndefined();
      });

      describe('a failed stored-key lookup (ApiKeyLookupError)', () => {
        function buildLookupFailureHandler(): LLMGenerationHandler {
          const mockApiKeyResolver = createMockApiKeyResolver();
          vi.mocked(mockApiKeyResolver.resolveApiKey).mockRejectedValue(
            new ApiKeyLookupError(AIProvider.OpenRouter, { cause: new Error('connection reset') })
          );
          return new LLMGenerationHandler(mockRAGService as any, mockPrisma, mockApiKeyResolver);
        }

        it('soft-fails as a transient server error, never throwing, a guest or the re-enter copy', async () => {
          // opts.attempts: 0 documents the production job shape (flowProducer.add, TASK-1497); the
          // handler's result does not depend on it.
          const job = {
            id: 'job-lookup-failure',
            attemptsMade: 0,
            opts: { attempts: 0 },
            data: createValidJobData(),
          } as Job<LLMGenerationJobData>;

          const result = await buildLookupFailureHandler().processJob(job);

          expect(result.success).toBe(false);
          expect(mockRAGService.generateResponse).not.toHaveBeenCalled();
          expect(result.errorInfo).toMatchObject({
            category: ApiErrorCategory.SERVER_ERROR,
            type: ApiErrorType.TRANSIENT,
            shouldRetry: false,
            userMessage: USER_ERROR_MESSAGES[ApiErrorCategory.SERVER_ERROR],
          });
          expect(result.errorInfo?.userActionMessage).toBeUndefined();
          expect(result.errorInfo?.technicalMessage).not.toContain("can't be read anymore");
        });
      });

      it('should always include errorInfo on failure results so bot-client can render spoiler-tag details', async () => {
        // Two paths populate errorInfo on a failed pipeline:
        // (1) GenerationStep failures (e.g. RAG rejection) — GenerationStep
        //     handles the error itself and writes errorInfo into context.result.
        // (2) Other step failures (e.g. DownloadAttachmentsStep throwing) —
        //     the outer LLMGenerationHandler catch populates errorInfo with a
        //     step-classified category (DownloadAttachments → MEDIA_NOT_FOUND).
        //
        // This test pins path (1) — that GenerationStep failures still produce
        // a result the bot-client can use. Path (2) — DownloadAttachmentsStep
        // throwing → MEDIA_NOT_FOUND classification — is pinned by the test
        // immediately above this one.
        //
        // Without errorInfo, bot-client falls through to the generic "Sorry,
        // I encountered an error" with no diagnostic content — observed
        // during the 2026-04-25 attachment incident.
        const jobData = createValidJobData();
        const job = { id: 'job-pipeline-fail-1', data: jobData } as Job<LLMGenerationJobData>;

        mockRAGService.generateResponse.mockRejectedValue(new Error('rate limited'));

        const result = await handler.processJob(job);

        expect(result.success).toBe(false);
        expect(result.errorInfo).toBeDefined();
        // Pin contract bits the bot-client downstream depends on. The exact
        // category/type may vary (rate_limit/transient for this RAG-rejected
        // case; media_not_found/permanent for DownloadAttachments) — what
        // matters is that the shape is non-empty and routable.
        expect(result.errorInfo?.category).toBeTruthy();
        expect(result.errorInfo?.type).toBeTruthy();
        expect(result.errorInfo?.referenceId.length ?? 0).toBeGreaterThan(0);
        // errorInfo.userMessage is a required producer-contract field on every
        // failure result — pin that ai-worker populates a non-empty string
        // (bot-client's buildErrorContent does not read errorInfo.userMessage;
        // its lookup precedence lives in buildErrorContent itself).
        expect(result.errorInfo?.userMessage.length ?? 0).toBeGreaterThan(0);
        // technicalMessage carries the root cause for logs and diagnostics —
        // verify the underlying error is preserved on errorInfo.
        expect(result.errorInfo?.technicalMessage).toContain('rate limited');
      });
    });

    describe('pipeline step order', () => {
      it('runs DownloadAttachmentsStep before DependencyStep', async () => {
        // Pins the ordering rationale in the constructor: DownloadAttachmentsStep
        // must turn attachment URLs into data: URLs before DependencyStep's
        // extended-context vision processing (via MultimodalProcessor's plain-WebM
        // sniff) consumes them — otherwise it would re-download from the CDN.
        const jobData = createValidJobData();
        const job = { id: 'job-order-check', data: jobData } as Job<LLMGenerationJobData>;

        const order: string[] = [];
        const realDownloadProcess = DownloadAttachmentsStep.prototype.process;
        const realDependencyProcess = DependencyStep.prototype.process;
        const downloadSpy = vi
          .spyOn(DownloadAttachmentsStep.prototype, 'process')
          .mockImplementation(function (this: DownloadAttachmentsStep, context) {
            order.push('DownloadAttachmentsStep');
            return realDownloadProcess.call(this, context);
          });
        const dependencySpy = vi
          .spyOn(DependencyStep.prototype, 'process')
          .mockImplementation(function (this: DependencyStep, context) {
            order.push('DependencyStep');
            return realDependencyProcess.call(this, context);
          });

        try {
          await handler.processJob(job);
          expect(order).toEqual(['DownloadAttachmentsStep', 'DependencyStep']);
        } finally {
          downloadSpy.mockRestore();
          dependencySpy.mockRestore();
        }
      });
    });

    describe('response structure', () => {
      it('should include attachment descriptions in response', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-attachments', data: jobData } as Job<LLMGenerationJobData>;

        mockRAGService.generateResponse.mockResolvedValue({
          content: 'Response text',
          attachmentDescriptions: 'Image shows a sunset.',
          retrievedMemories: 2,
          tokensIn: 150,
          tokensOut: 50,
          modelUsed: 'test-model',
        });

        const result = await handler.processJob(job);

        expect(result.attachmentDescriptions).toBe('Image shows a sunset.');
      });

      it('should include referenced messages descriptions in response', async () => {
        const jobData = createValidJobData();
        const job = { id: 'job-refs', data: jobData } as Job<LLMGenerationJobData>;

        mockRAGService.generateResponse.mockResolvedValue({
          content: 'Response about referenced messages',
          referencedMessagesDescriptions: 'User replied to: "Original message"',
          retrievedMemories: 1,
          tokensIn: 130,
          tokensOut: 50,
          modelUsed: 'test-model',
        });

        const result = await handler.processJob(job);

        expect(result.referencedMessagesDescriptions).toBe('User replied to: "Original message"');
      });
    });

    describe('cross-job state isolation', () => {
      it('should not leak preprocessing results from one job to another', async () => {
        // Job 1: Has preprocessed attachments from dependencies
        const job1Data = createValidJobData({
          dependencies: [
            {
              jobId: 'image-job-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}image-001`,
            },
          ],
        });
        const job1 = { id: 'job-1-with-deps', data: job1Data } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValueOnce({
          success: true,
          descriptions: [
            { url: 'https://example.com/job1-image.png', description: 'Job 1 image description' },
          ],
        });

        const result1 = await handler.processJob(job1);
        expect(result1.success).toBe(true);

        // Verify Job 1 had preprocessed attachments
        const job1RagCall = mockRAGService.generateResponse.mock.calls[0];
        const job1Context = job1RagCall[2];
        expect(job1Context.preprocessedAttachments).toBeDefined();
        expect(job1Context.preprocessedAttachments).toHaveLength(1);
        expect(job1Context.preprocessedAttachments[0].description).toBe('Job 1 image description');

        // Clear mocks for job 2
        mockRAGService.generateResponse.mockClear();
        mockGetJobResult.mockClear();

        // Job 2: Has NO dependencies - should NOT inherit Job 1's preprocessing results
        const job2Data = createValidJobData({
          dependencies: undefined, // No dependencies!
        });
        const job2 = { id: 'job-2-no-deps', data: job2Data } as Job<LLMGenerationJobData>;

        const result2 = await handler.processJob(job2);
        expect(result2.success).toBe(true);

        // Verify Job 2 did NOT receive Job 1's preprocessed attachments
        const job2RagCall = mockRAGService.generateResponse.mock.calls[0];
        const job2Context = job2RagCall[2];
        expect(job2Context.preprocessedAttachments).toBeUndefined();

        // Redis should not have been called since Job 2 has no dependencies
        expect(mockGetJobResult).not.toHaveBeenCalled();
      });

      it('should reset preprocessing results even when job has empty dependencies array', async () => {
        // Job 1: Has preprocessed attachments
        const job1Data = createValidJobData({
          dependencies: [
            {
              jobId: 'image-job-001',
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}image-001`,
            },
          ],
        });
        const job1 = { id: 'job-1', data: job1Data } as Job<LLMGenerationJobData>;

        mockGetJobResult.mockResolvedValueOnce({
          success: true,
          descriptions: [{ url: 'https://example.com/job1-image.png', description: 'Job 1 image' }],
        });

        await handler.processJob(job1);

        // Clear mocks
        mockRAGService.generateResponse.mockClear();
        mockGetJobResult.mockClear();

        // Job 2: Has empty dependencies array (not undefined)
        const job2Data = createValidJobData({
          dependencies: [], // Empty array!
        });
        const job2 = { id: 'job-2-empty-deps', data: job2Data } as Job<LLMGenerationJobData>;

        const result2 = await handler.processJob(job2);
        expect(result2.success).toBe(true);

        // Verify Job 2 has no preprocessing results
        const job2RagCall = mockRAGService.generateResponse.mock.calls[0];
        const job2Context = job2RagCall[2];
        expect(job2Context.preprocessedAttachments).toBeUndefined();
      });
    });
  });

  // ===== persistSuccessDiagnostic ==========================================

  describe('persistSuccessDiagnostic', () => {
    // Success-path storeDiagnosticLog runs from this orchestrator helper
    // (not inline in GenerationStep) so TTSStep has a chance to record TTS
    // attribution before the log is finalized. Error paths still store
    // inline in GenerationStep because the pipeline aborts before TTSStep
    // on failure. These tests pin the three branches of the guard separately
    // — without them, removing or weakening the guard would leave no
    // failing assertion.

    it('stores once on the success path (post-pipeline, not from GenerationStep)', async () => {
      const job = {
        id: 'job-persist-success',
        data: createValidJobData(),
      } as Job<LLMGenerationJobData>;

      const result = await handler.processJob(job);

      expect(result.success).toBe(true);
      // Exactly one store: the post-pipeline call from persistSuccessDiagnostic.
      // GenerationStep does NOT store on the success path (its inline store is
      // error-path only).
      expect(mockStoreDiagnosticLog).toHaveBeenCalledTimes(1);
    });

    it('does not store from persistSuccessDiagnostic when the result is unsuccessful', async () => {
      // Force GenerationStep down its error path by having the RAG service throw.
      // GenerationStep catches the throw, records the error inline (via its own
      // storeDiagnosticLog call), and returns success: false. The pipeline loop
      // completes without throwing, so persistSuccessDiagnostic fires — and
      // its `success !== true` guard must short-circuit so we don't double-store.
      mockRAGService.generateResponse.mockRejectedValueOnce(new Error('RAG synthetic failure'));
      const job = {
        id: 'job-persist-error',
        data: createValidJobData(),
      } as Job<LLMGenerationJobData>;

      const result = await handler.processJob(job);

      expect(result.success).toBe(false);
      // Exactly one store: the inline GenerationStep error-path call. If
      // persistSuccessDiagnostic also fired, we'd see 2.
      expect(mockStoreDiagnosticLog).toHaveBeenCalledTimes(1);
    });

    it('does not store when context.diagnosticCollector is undefined', () => {
      // This branch is structurally unreachable through processJob because
      // GenerationStep always initializes a collector. Direct invocation with
      // a bare context pins the guard so a future refactor that loosens
      // collector init doesn't accidentally start storing on null collectors.
      const persist = (ctx: GenerationContext): void =>
        persistSuccessDiagnostic({} as unknown as PrismaClient, ctx);

      const ctx: GenerationContext = {
        job: { id: 'job-no-collector' } as Job<LLMGenerationJobData>,
        startTime: Date.now(),
        result: {
          requestId: 'req-no-collector',
          success: true,
          content: 'ignored',
        },
        // diagnosticCollector intentionally undefined
      };

      persist(ctx);

      expect(mockStoreDiagnosticLog).not.toHaveBeenCalled();
    });
  });
});
