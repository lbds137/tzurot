/**
 * Unit Tests for AIJobProcessor
 *
 * These tests complement the component tests (AIJobProcessor.component.test.ts)
 * by testing paths not covered by the component tests, including:
 * - Audio transcription job routing and result storage
 * - Image description job routing and result storage
 * - Error handling in persistAndPublishResult
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIJobProcessor, deriveByok } from './AIJobProcessor.js';
import type { Job } from 'bullmq';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ConversationalRAGService } from '../services/ConversationalRAGService.js';
import type { ApiKeyResolver } from '../services/ApiKeyResolver.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { JobType } from '@tzurot/common-types/constants/queue';
import {
  type AudioTranscriptionJobData,
  type ImageDescriptionJobData,
  type LLMGenerationJobData,
  type AnyJobData,
  type AudioTranscriptionResult,
  type ImageDescriptionResult,
} from '@tzurot/common-types/types/jobs';

// Mock modules
vi.mock('../redis.js', () => ({
  redisService: {
    storeJobResult: vi.fn().mockResolvedValue(undefined),
    publishJobResult: vi.fn().mockResolvedValue(undefined),
    getJobResult: vi.fn().mockResolvedValue(null),
    markMessageProcessing: vi.fn().mockResolvedValue(true),
    releaseMessageLock: vi.fn().mockResolvedValue(undefined),
  },
  // Sentinel object: the name-routed dispatch tests assert this exact
  // reference crosses the seam into the shapes processors' deps.
  shapesFetchGate: { name: 'mock-shapes-fetch-gate' },
}));

vi.mock('./AudioTranscriptionJob.js', () => ({
  processAudioTranscriptionJob: vi.fn(),
}));

vi.mock('./ImageDescriptionJob.js', () => ({
  processImageDescriptionJob: vi.fn(),
}));

vi.mock('./ShapesImportJob.js', () => ({
  processShapesImportJob: vi.fn(),
}));

vi.mock('./ShapesExportJob.js', () => ({
  processShapesExportJob: vi.fn(),
}));

vi.mock('./AccountExportJob.js', () => ({
  processAccountExportJob: vi.fn(),
}));

vi.mock('./CleanupJobResults.js', () => ({
  cleanupOldJobResults: vi.fn().mockResolvedValue(undefined),
}));

// Mock LLMGenerationHandler with a mock processJob function we can control
const mockProcessJob = vi.fn().mockResolvedValue({
  requestId: 'req-llm-123',
  success: true,
  content: 'AI response',
  metadata: {
    tokensIn: 100,
    tokensOut: 50,
    modelUsed: 'test-model',
    providerUsed: 'openrouter',
  },
});

vi.mock('./handlers/LLMGenerationHandler.js', () => ({
  LLMGenerationHandler: class MockLLMGenerationHandler {
    processJob = mockProcessJob;
  },
}));

// Import mocked modules
import { redisService, shapesFetchGate } from '../redis.js';
import { processAudioTranscriptionJob } from './AudioTranscriptionJob.js';
import { processImageDescriptionJob } from './ImageDescriptionJob.js';
import { processShapesImportJob } from './ShapesImportJob.js';
import { processShapesExportJob } from './ShapesExportJob.js';
import { processAccountExportJob } from './AccountExportJob.js';
import { cleanupOldJobResults } from './CleanupJobResults.js';

// Create mock factories
function createMockPrisma(): PrismaClient {
  return {
    jobResult: {
      create: vi.fn().mockResolvedValue({ id: 'result-123' }),
    },
    usageLog: {
      create: vi.fn().mockResolvedValue({ id: 'usage-123' }),
    },
    user: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  } as unknown as PrismaClient;
}

function createMockRAGService(): ConversationalRAGService {
  return {
    generateResponse: vi.fn().mockResolvedValue({
      content: 'Mocked AI response',
      tokensIn: 80,
      tokensOut: 20,
      retrievedMemories: 5,
      modelUsed: 'test-model',
    }),
  } as unknown as ConversationalRAGService;
}

function createMockApiKeyResolver(elevenlabsApiKey?: string): ApiKeyResolver {
  return {
    resolveApiKey: vi.fn().mockImplementation((_userId: string, provider: AIProvider) => {
      if (provider === AIProvider.ElevenLabs && elevenlabsApiKey !== undefined) {
        return Promise.resolve({
          apiKey: elevenlabsApiKey,
          source: 'user',
          provider: AIProvider.ElevenLabs,
          isGuestMode: false,
        });
      }
      // Default: guest mode (no key)
      return Promise.resolve({
        apiKey: 'system-key',
        source: 'system',
        provider: provider ?? AIProvider.OpenRouter,
        isGuestMode: true,
      });
    }),
    invalidateCacheForUser: vi.fn(),
  } as unknown as ApiKeyResolver;
}

/** Minimal SttResolver double — only the methods the audio path calls. */
function createMockSttResolver(
  provider: 'mistral' | 'elevenlabs' | 'voice-engine' = 'voice-engine'
) {
  return {
    resolveProvider: vi.fn().mockResolvedValue({
      provider,
      source: provider === 'voice-engine' ? 'hardcoded' : 'user-default',
    }),
    invalidateUserCache: vi.fn(),
  } as never;
}

function createMockJob<T>(data: T, id = 'job-123'): Job<T> {
  return {
    id,
    data,
    progress: vi.fn(),
    updateProgress: vi.fn(),
    log: vi.fn(),
  } as unknown as Job<T>;
}

// Common test data
const baseContext = {
  kind: 'envelope' as const,
  userId: 'user-123',
  channelId: 'channel-123',
};

const baseResponseDestination = {
  type: 'discord' as const,
  channelId: 'channel-123',
};

describe('AIJobProcessor', () => {
  let processor: AIJobProcessor;
  let mockPrisma: PrismaClient;
  let mockRAGService: ConversationalRAGService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = createMockPrisma();
    mockRAGService = createMockRAGService();
    // Reset the mockProcessJob to default behavior
    mockProcessJob.mockResolvedValue({
      requestId: 'req-llm-123',
      success: true,
      content: 'AI response',
      metadata: {
        tokensIn: 100,
        tokensOut: 50,
        modelUsed: 'test-model',
        providerUsed: 'openrouter',
      },
    });
    processor = new AIJobProcessor({ prisma: mockPrisma, ragService: mockRAGService });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('constructs its own RAG service + resolvers when none are injected (production default path)', () => {
    // Exercises the `?? new ...` DI-default branches — notably the
    // ConversationalRAGService default-construction — that every injected-mock
    // test skips. Proves the no-DI production wiring constructs without throwing.
    expect(() => new AIJobProcessor({ prisma: mockPrisma })).not.toThrow();
  });

  describe('constructor', () => {
    it('should create instance with injected dependencies', () => {
      expect(processor).toBeInstanceOf(AIJobProcessor);
    });
  });

  describe('healthCheck', () => {
    it('should return true', () => {
      expect(processor.healthCheck()).toBe(true);
    });
  });

  describe('processJob - name-routed jobs (shapes import/export, account export)', () => {
    // These jobs route on job.name BEFORE job.data.jobType is read — a
    // mis-route here fails silent-weird (the wrong processor rejects a
    // payload it never expected), so each name is pinned to its processor
    // and the deps that cross the seam are asserted (rule 7).
    function createNamedJob(name: JobType): Job<AnyJobData> {
      return { id: `job-${name}`, name, data: {} } as unknown as Job<AnyJobData>;
    }

    it('routes shapes-import to processShapesImportJob with the memory adapter and fetch gate', async () => {
      const memoryManager = { name: 'mock-memory-adapter' };
      const withMemory = new AIJobProcessor({
        prisma: mockPrisma,
        ragService: mockRAGService,
        memoryManager: memoryManager as never,
      });
      const job = createNamedJob(JobType.ShapesImport);
      const importResult = { success: true, personalityName: 'Imported' };
      vi.mocked(processShapesImportJob).mockResolvedValue(importResult as never);

      const result = await withMemory.processJob(job);

      expect(processShapesImportJob).toHaveBeenCalledWith(job, {
        prisma: mockPrisma,
        memoryAdapter: memoryManager,
        fetchGate: shapesFetchGate,
      });
      expect(result).toBe(importResult);
    });

    it('rejects shapes-import without touching the processor when no memory adapter is wired', async () => {
      const job = createNamedJob(JobType.ShapesImport);

      await expect(processor.processJob(job)).rejects.toThrow('Memory manager not available');
      expect(processShapesImportJob).not.toHaveBeenCalled();
    });

    it('routes shapes-export to processShapesExportJob with the prisma client and fetch gate', async () => {
      const job = createNamedJob(JobType.ShapesExport);
      const exportResult = { success: true, fileName: 'export.zip' };
      vi.mocked(processShapesExportJob).mockResolvedValue(exportResult as never);

      const result = await processor.processJob(job);

      expect(processShapesExportJob).toHaveBeenCalledWith(job, {
        prisma: mockPrisma,
        fetchGate: shapesFetchGate,
      });
      expect(result).toBe(exportResult);
    });

    it('routes account-export to processAccountExportJob with the prisma client', async () => {
      const job = createNamedJob(JobType.AccountExport);
      const accountResult = { success: true, exportJobId: 'export-1' };
      vi.mocked(processAccountExportJob).mockResolvedValue(accountResult as never);

      const result = await processor.processJob(job);

      expect(processAccountExportJob).toHaveBeenCalledWith(job, mockPrisma);
      expect(result).toBe(accountResult);
    });
  });

  describe('processJob - job routing', () => {
    describe('audio transcription jobs', () => {
      const audioJobData: AudioTranscriptionJobData = {
        requestId: 'req-audio-123',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice-message.ogg',
          size: 2048,
          isVoiceMessage: true,
        },
        context: baseContext,
        responseDestination: baseResponseDestination,
      };

      const audioResult: AudioTranscriptionResult = {
        requestId: 'req-audio-123',
        success: true,
        content: 'Hello, this is a voice message',
        metadata: {
          processingTimeMs: 1500,
        },
      };

      it('should route audio transcription jobs to the audio handler', async () => {
        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        const result = await processor.processJob(job);

        // STT cascade with no user settings resolves to voice-engine; no API
        // key is fetched for that provider so apiKey is undefined.
        expect(processAudioTranscriptionJob).toHaveBeenCalledWith(job, {
          provider: 'voice-engine',
          apiKey: undefined,
        });
        expect(result).toEqual(audioResult);
      });

      it('should store audio result in Redis with user-namespaced key', async () => {
        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processor.processJob(job);

        expect(redisService.storeJobResult).toHaveBeenCalledWith(
          'user-123:audio-job-123',
          audioResult
        );
      });

      it('should NOT persist audio result to database (preprocessing job)', async () => {
        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processor.processJob(job);

        // Audio transcription is a preprocessing job - doesn't need delivery tracking
        expect(mockPrisma.jobResult.create).not.toHaveBeenCalled();
      });

      it('should NOT publish audio result to Redis stream (preprocessing job)', async () => {
        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processor.processJob(job);

        // Audio transcription is a preprocessing job - it uses wait=true pattern
        // and doesn't need async delivery to bot-client
        expect(redisService.publishJobResult).not.toHaveBeenCalled();
      });

      it('should use requestId as fallback when job.id is undefined', async () => {
        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData);
        job.id = undefined;

        await processor.processJob(job);

        expect(redisService.storeJobResult).toHaveBeenCalledWith(
          'user-123:req-audio-123',
          audioResult
        );
      });

      it('should use "unknown" userId when context.userId is missing', async () => {
        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const jobDataWithoutUserId = {
          ...audioJobData,
          context: { channelId: 'channel-123' } as AudioTranscriptionJobData['context'],
        };
        const job = createMockJob(jobDataWithoutUserId, 'audio-job-123');

        await processor.processJob(job);

        expect(redisService.storeJobResult).toHaveBeenCalledWith(
          'unknown:audio-job-123',
          audioResult
        );
      });

      it('resolves ElevenLabs API key when STT cascade picks elevenlabs', async () => {
        const elApiKey = 'el-test-key-abc';
        const mockResolver = createMockApiKeyResolver(elApiKey);
        const mockStt = createMockSttResolver('elevenlabs');
        const processorWithResolver = new AIJobProcessor({
          prisma: mockPrisma,
          ragService: mockRAGService,
          apiKeyResolver: mockResolver,
          sttResolver: mockStt,
        });

        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processorWithResolver.processJob(job);

        expect(mockResolver.resolveApiKey).toHaveBeenCalledWith('user-123', AIProvider.ElevenLabs);
        expect(processAudioTranscriptionJob).toHaveBeenCalledWith(job, {
          provider: 'elevenlabs',
          apiKey: elApiKey,
        });
      });

      it('transcribes a reroll with the payer key and the author STT preference', async () => {
        const mockResolver = createMockApiKeyResolver('el-test-key-abc');
        const mockStt = createMockSttResolver('elevenlabs');
        const processorWithResolver = new AIJobProcessor({
          prisma: mockPrisma,
          ragService: mockRAGService,
          apiKeyResolver: mockResolver,
          sttResolver: mockStt,
        });

        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(
          {
            ...audioJobData,
            context: { ...audioJobData.context, payerUserId: 'operator-999' },
          },
          'audio-job-123'
        );

        await processorWithResolver.processJob(job);

        expect(mockResolver.resolveApiKey).toHaveBeenCalledWith(
          'operator-999',
          AIProvider.ElevenLabs
        );
        expect(
          (mockStt as unknown as { resolveProvider: ReturnType<typeof vi.fn> }).resolveProvider
        ).toHaveBeenCalledWith('user-123');
      });

      it('resolves Mistral API key when STT cascade picks mistral', async () => {
        const mistralKey = 'mistral-test-key';
        const mockResolver = {
          resolveApiKey: vi.fn().mockImplementation((_userId: string, provider: AIProvider) => {
            if (provider === AIProvider.Mistral) {
              return Promise.resolve({
                apiKey: mistralKey,
                source: 'user',
                provider: AIProvider.Mistral,
                isGuestMode: false,
              });
            }
            return Promise.resolve({
              apiKey: 'system-key',
              source: 'system',
              provider,
              isGuestMode: true,
            });
          }),
          invalidateCacheForUser: vi.fn(),
        } as unknown as ApiKeyResolver;
        const mockStt = createMockSttResolver('mistral');
        const processorWithResolver = new AIJobProcessor({
          prisma: mockPrisma,
          ragService: mockRAGService,
          apiKeyResolver: mockResolver,
          sttResolver: mockStt,
        });

        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processorWithResolver.processJob(job);

        expect(mockResolver.resolveApiKey).toHaveBeenCalledWith('user-123', AIProvider.Mistral);
        expect(processAudioTranscriptionJob).toHaveBeenCalledWith(job, {
          provider: 'mistral',
          apiKey: mistralKey,
        });
      });

      it('passes undefined apiKey when STT cascade picks voice-engine (no key needed)', async () => {
        const mockResolver = createMockApiKeyResolver();
        const mockStt = createMockSttResolver('voice-engine');
        const processorWithResolver = new AIJobProcessor({
          prisma: mockPrisma,
          ragService: mockRAGService,
          apiKeyResolver: mockResolver,
          sttResolver: mockStt,
        });

        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processorWithResolver.processJob(job);

        // voice-engine doesn't need a key, so resolveApiKey is skipped entirely.
        expect(mockResolver.resolveApiKey).not.toHaveBeenCalled();
        expect(processAudioTranscriptionJob).toHaveBeenCalledWith(job, {
          provider: 'voice-engine',
          apiKey: undefined,
        });
      });

      it('falls back to undefined apiKey when key resolver throws for the BYOK path', async () => {
        const mockResolver = createMockApiKeyResolver();
        vi.mocked(mockResolver.resolveApiKey).mockRejectedValue(new Error('DB error'));
        const mockStt = createMockSttResolver('elevenlabs');
        const processorWithResolver = new AIJobProcessor({
          prisma: mockPrisma,
          ragService: mockRAGService,
          apiKeyResolver: mockResolver,
          sttResolver: mockStt,
        });

        vi.mocked(processAudioTranscriptionJob).mockResolvedValue(audioResult);
        const job = createMockJob(audioJobData, 'audio-job-123');

        await processorWithResolver.processJob(job);

        // AudioProcessor handles missing apiKey by falling through to voice-engine.
        expect(processAudioTranscriptionJob).toHaveBeenCalledWith(job, {
          provider: 'elevenlabs',
          apiKey: undefined,
        });
      });
    });

    describe('image description jobs', () => {
      const imageJobData: ImageDescriptionJobData = {
        requestId: 'req-image-123',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            name: 'photo.png',
            size: 4096,
          },
        ],
        personality: {
          id: 'personality-123',
          name: 'TestBot',
          displayName: 'Test Bot',
          slug: 'testbot',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant.',
          model: 'test-model',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        context: baseContext,
        responseDestination: baseResponseDestination,
      };

      const imageResult: ImageDescriptionResult = {
        requestId: 'req-image-123',
        success: true,
        descriptions: [
          { url: 'https://example.com/image.jpg', description: 'A beautiful landscape photo' },
        ],
        metadata: {
          processingTimeMs: 2000,
          imageCount: 1,
        },
      };

      it('should route image description jobs to the image handler', async () => {
        vi.mocked(processImageDescriptionJob).mockResolvedValue(imageResult);
        const job = createMockJob(imageJobData, 'image-job-123');

        const result = await processor.processJob(job);

        // processImageDescriptionJob receives job and apiKeyResolver (for guest mode detection)
        expect(processImageDescriptionJob).toHaveBeenCalledWith(job, expect.any(Object));
        expect(result).toEqual(imageResult);
      });

      it('should store image result in Redis with user-namespaced key', async () => {
        vi.mocked(processImageDescriptionJob).mockResolvedValue(imageResult);
        const job = createMockJob(imageJobData, 'image-job-123');

        await processor.processJob(job);

        expect(redisService.storeJobResult).toHaveBeenCalledWith(
          'user-123:image-job-123',
          imageResult
        );
      });

      it('should NOT persist image result to database (preprocessing job)', async () => {
        vi.mocked(processImageDescriptionJob).mockResolvedValue(imageResult);
        const job = createMockJob(imageJobData, 'image-job-123');

        await processor.processJob(job);

        // Image description is a preprocessing job - doesn't need delivery tracking
        expect(mockPrisma.jobResult.create).not.toHaveBeenCalled();
      });

      it('should NOT publish image result to Redis stream (preprocessing job)', async () => {
        vi.mocked(processImageDescriptionJob).mockResolvedValue(imageResult);
        const job = createMockJob(imageJobData, 'image-job-123');

        await processor.processJob(job);

        // Image description is a preprocessing job - it uses wait=true pattern
        // and doesn't need async delivery to bot-client
        expect(redisService.publishJobResult).not.toHaveBeenCalled();
      });

      it('should use "unknown" userId when context.userId is missing', async () => {
        vi.mocked(processImageDescriptionJob).mockResolvedValue(imageResult);
        const jobDataWithoutUserId = {
          ...imageJobData,
          context: { channelId: 'channel-123' } as ImageDescriptionJobData['context'],
        };
        const job = createMockJob(jobDataWithoutUserId, 'image-job-123');

        await processor.processJob(job);

        expect(redisService.storeJobResult).toHaveBeenCalledWith(
          'unknown:image-job-123',
          imageResult
        );
      });
    });

    describe('unknown job types', () => {
      it('should throw error for unknown job type', async () => {
        // Use type assertion to bypass type checking - we're testing invalid input handling
        const unknownJobData = {
          requestId: 'req-unknown-123',
          jobType: 'unknown-type' as JobType,
          context: baseContext,
          responseDestination: baseResponseDestination,
        } as unknown as AnyJobData;
        const job = createMockJob(unknownJobData, 'unknown-job-123');

        await expect(processor.processJob(job)).rejects.toThrow('Unknown job type: unknown-type');
      });
    });
  });

  describe('LLM generation jobs', () => {
    const baseLLMJobData: LLMGenerationJobData = {
      requestId: 'req-llm-123',
      jobType: JobType.LLMGeneration,
      message: 'Hello, AI!',
      personality: {
        id: 'personality-123',
        name: 'TestBot',
        displayName: 'Test Bot',
        slug: 'testbot',
        ownerId: 'owner-uuid-test',
        systemPrompt: 'You are a helpful assistant.',
        model: 'test-model',
        provider: 'openrouter',
        temperature: 0.7,
        maxTokens: 2000,
        contextWindowTokens: 8192,
        characterInfo: 'A helpful test personality',
        personalityTraits: 'Helpful, friendly',
        voiceEnabled: false,
      },
      context: {
        ...baseContext,
        userInternalId: 'user-internal-uuid-123',
      },
      responseDestination: baseResponseDestination,
    };

    it('should route LLM generation jobs to the LLM handler', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      const result = await processor.processJob(job);

      expect(result.success).toBe(true);
      // Narrow type to access content property
      expect('content' in result && result.content).toBe('AI response');
    });

    it('should log usage when job succeeds with userInternalId', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-internal-uuid-123',
          model: 'test-model',
          provider: 'openrouter',
          tokensIn: 100,
          tokensOut: 50,
          requestType: 'llm_generation',
        }),
      });
    });

    it('maps a system/free-tier call (isGuestMode: true) to byok: false', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          providerUsed: 'openrouter',
          isGuestMode: true,
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ byok: false }),
      });
    });

    it('maps a BYOK call (isGuestMode: false) to byok: true', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          providerUsed: 'openrouter',
          isGuestMode: false,
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ byok: true }),
      });
    });

    it('maps an absent isGuestMode (system/background call) to byok: null, never false', async () => {
      // Default mockProcessJob fixture omits isGuestMode entirely.
      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ byok: null }),
      });
    });

    it('carries text-generation pipeline latency onto latencyMs', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          providerUsed: 'openrouter',
          processingTimeMs: 1234,
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ latencyMs: 1234 }),
      });
    });

    it('leaves latencyMs null (never 0) when processingTimeMs is absent from metadata', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ latencyMs: null }),
      });
    });

    it('carries cacheReadTokens and cacheWriteTokens from result.metadata into usageLog.create', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          tokensIn: 100,
          tokensOut: 50,
          cacheReadTokens: 80,
          cacheWriteTokens: 20,
          modelUsed: 'test-model',
          providerUsed: 'openrouter',
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cacheReadTokens: 80,
          cacheWriteTokens: 20,
        }),
      });
    });

    it('leaves cacheReadTokens and cacheWriteTokens null (never 0) when metadata carries no cache detail', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cacheReadTokens: null,
          cacheWriteTokens: null,
        }),
      });
    });

    it('coerces non-integer, negative, or >int32 cache token counts to null without dropping valid siblings', async () => {
      mockProcessJob
        .mockResolvedValueOnce({
          requestId: 'req-llm-123',
          success: true,
          content: 'AI response',
          metadata: {
            tokensIn: 100,
            tokensOut: 50,
            cacheReadTokens: 1.5,
            cacheWriteTokens: -5,
            modelUsed: 'test-model',
            providerUsed: 'openrouter',
          },
        })
        .mockResolvedValueOnce({
          requestId: 'req-llm-123',
          success: true,
          content: 'AI response',
          metadata: {
            tokensIn: 100,
            tokensOut: 50,
            cacheReadTokens: 3000000000,
            cacheWriteTokens: 40,
            modelUsed: 'test-model',
            providerUsed: 'openrouter',
          },
        });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenNthCalledWith(1, {
        data: expect.objectContaining({
          tokensIn: 100,
          tokensOut: 50,
          cacheReadTokens: null,
          cacheWriteTokens: null,
        }),
      });
      expect(mockPrisma.usageLog.create).toHaveBeenNthCalledWith(2, {
        data: expect.objectContaining({
          tokensIn: 100,
          tokensOut: 50,
          cacheReadTokens: null,
          cacheWriteTokens: 40,
        }),
      });
    });

    it('attributes the usage row to the generating personality', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');
      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ personalityId: 'personality-123' }),
      });
    });

    it('stamps notifyOptedInAt on the first real generation (null-guarded)', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      // The deliberate-use signal that release-DM eligibility gates on: only
      // written for rows where it is still null, so it's a one-time stamp.
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'user-internal-uuid-123', notifyOptedInAt: null },
        data: { notifyOptedInAt: expect.any(Date) },
      });
    });

    it('lifts an infrastructure auto-disable on a real generation (flag-guarded)', async () => {
      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      // Deliberate use = the user is demonstrably back in reach; the
      // notifyAutoDisabledAt guard keeps explicit opt-outs (flag never set)
      // untouchable by this path.
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'user-internal-uuid-123', notifyAutoDisabledAt: { not: null } },
        data: { notifyEnabled: true, notifyAutoDisabledAt: null },
      });
    });

    it('still succeeds when the notifyOptedInAt stamp write fails (best-effort)', async () => {
      vi.mocked(mockPrisma.user.updateMany).mockRejectedValueOnce(new Error('db down'));
      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      const result = await processor.processJob(job);

      // The stamp is bookkeeping on an already-delivered generation — a
      // failed write must never fail the response.
      expect(result.success).toBe(true);
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    it('should skip usage logging when userInternalId is undefined', async () => {
      const jobDataWithoutInternalId = {
        ...baseLLMJobData,
        context: { ...baseContext }, // No userInternalId
      };
      const job = createMockJob(jobDataWithoutInternalId, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).not.toHaveBeenCalled();
      // No user id → nothing to stamp either.
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('should skip usage logging when userInternalId is empty string', async () => {
      const jobDataWithEmptyInternalId = {
        ...baseLLMJobData,
        context: { ...baseContext, userInternalId: '' },
      };
      const job = createMockJob(jobDataWithEmptyInternalId, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).not.toHaveBeenCalled();
      // No user id → nothing to stamp either.
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('should skip usage logging when job fails', async () => {
      // Override the mock to return a failed result
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: false,
        error: 'AI generation failed',
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).not.toHaveBeenCalled();
    });

    it('should use personality model when modelUsed is missing from metadata', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          tokensIn: 100,
          tokensOut: 50,
          // modelUsed is missing
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          model: 'test-model', // Falls back to personality.model
        }),
      });
    });

    it('should default to openrouter provider when providerUsed is missing', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          tokensIn: 100,
          tokensOut: 50,
          modelUsed: 'test-model',
          // providerUsed is missing
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          provider: 'openrouter', // Default
        }),
      });
    });

    it('should not fail job when usage logging fails after all retries', async () => {
      vi.mocked(mockPrisma.usageLog.create).mockRejectedValue(
        new Error('Database error during usage logging')
      );

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      // Should not throw - usage logging errors are non-fatal
      const result = await processor.processJob(job);
      expect(result.success).toBe(true);

      // Should have attempted 3 times (with retry)
      expect(mockPrisma.usageLog.create).toHaveBeenCalledTimes(3);
    });

    it('should succeed on retry after initial failure', async () => {
      // First call fails, second succeeds
      vi.mocked(mockPrisma.usageLog.create)
        .mockRejectedValueOnce(new Error('Transient error'))
        .mockResolvedValueOnce({ id: 'usage-123' } as never);

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      const result = await processor.processJob(job);
      expect(result.success).toBe(true);

      // Should have called twice (initial + one retry)
      expect(mockPrisma.usageLog.create).toHaveBeenCalledTimes(2);
    });

    it('should succeed on third retry after two failures', async () => {
      // First two calls fail, third succeeds
      vi.mocked(mockPrisma.usageLog.create)
        .mockRejectedValueOnce(new Error('Transient error 1'))
        .mockRejectedValueOnce(new Error('Transient error 2'))
        .mockResolvedValueOnce({ id: 'usage-123' } as never);

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      const result = await processor.processJob(job);
      expect(result.success).toBe(true);

      // Should have called three times
      expect(mockPrisma.usageLog.create).toHaveBeenCalledTimes(3);
    });

    it('should default tokens to 0 when missing from metadata', async () => {
      mockProcessJob.mockResolvedValueOnce({
        requestId: 'req-llm-123',
        success: true,
        content: 'AI response',
        metadata: {
          modelUsed: 'test-model',
          // tokensIn and tokensOut are missing
        },
      });

      const job = createMockJob(baseLLMJobData, 'llm-job-123');

      await processor.processJob(job);

      expect(mockPrisma.usageLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tokensIn: 0,
          tokensOut: 0,
        }),
      });
    });

    describe('idempotency', () => {
      it('should skip processing when message was already processed', async () => {
        vi.mocked(redisService.markMessageProcessing).mockResolvedValueOnce(false);

        const jobDataWithTriggerMessageId = {
          ...baseLLMJobData,
          context: { ...baseLLMJobData.context, triggerMessageId: 'discord-msg-123' },
        };
        const job = createMockJob(jobDataWithTriggerMessageId, 'llm-job-123');

        const result = await processor.processJob(job);
        const llmResult =
          result as import('@tzurot/common-types/types/schemas/generation').LLMGenerationResult;

        expect(llmResult.success).toBe(false);
        expect(llmResult.error).toBe('Duplicate message - already processed');
        expect(llmResult.metadata).toEqual({
          triggerMessageId: 'discord-msg-123',
          skipReason: 'idempotency_check_failed',
        });
        expect(mockProcessJob).not.toHaveBeenCalled();
        expect(redisService.releaseMessageLock).not.toHaveBeenCalled();
      });

      it('should process message and keep lock on success', async () => {
        vi.mocked(redisService.markMessageProcessing).mockResolvedValueOnce(true);

        const jobDataWithTriggerMessageId = {
          ...baseLLMJobData,
          context: { ...baseLLMJobData.context, triggerMessageId: 'discord-msg-123' },
        };
        const job = createMockJob(jobDataWithTriggerMessageId, 'llm-job-123');

        const result = await processor.processJob(job);

        expect(result.success).toBe(true);
        expect(mockProcessJob).toHaveBeenCalled();
        // The job ID must cross the seam: the lock is ownership-aware, and a
        // stall re-run can only recognize its own orphaned lock if the
        // acquiring job's ID was stored as the lock value.
        expect(redisService.markMessageProcessing).toHaveBeenCalledWith(
          'discord-msg-123',
          'personality-123',
          'llm-job-123'
        );
        // Lock should NOT be released on success
        expect(redisService.releaseMessageLock).not.toHaveBeenCalled();
      });

      it('should release lock when processing fails', async () => {
        vi.mocked(redisService.markMessageProcessing).mockResolvedValueOnce(true);
        mockProcessJob.mockRejectedValueOnce(new Error('LLM API timeout'));

        const jobDataWithTriggerMessageId = {
          ...baseLLMJobData,
          context: { ...baseLLMJobData.context, triggerMessageId: 'discord-msg-123' },
        };
        const job = createMockJob(jobDataWithTriggerMessageId, 'llm-job-123');

        await expect(processor.processJob(job)).rejects.toThrow('LLM API timeout');

        // Lock should be released on failure to allow retries — composite
        // key (messageId, personalityId) so multi-tag fan-out can dedupe
        // per-personality.
        expect(redisService.releaseMessageLock).toHaveBeenCalledWith(
          'discord-msg-123',
          'personality-123'
        );
      });

      describe('reroll jobs', () => {
        const rerollData = () => ({
          ...baseLLMJobData,
          context: {
            ...baseLLMJobData.context,
            triggerMessageId: 'discord-msg-123',
            reroll: { rowId: 'row-9', attemptId: 'attempt-1', payerUserId: 'operator-999' },
          },
        });

        it('processes while the trigger ordinary lock is held, locking on its own identity', async () => {
          // The ordinary (trigger, personality) lock is held; only another key is free.
          vi.mocked(redisService.markMessageProcessing).mockImplementation(
            async (key: string) => key !== 'discord-msg-123'
          );

          const result = await processor.processJob(createMockJob(rerollData(), 'llm-job-123'));

          expect(result.success).toBe(true);
          expect(mockProcessJob).toHaveBeenCalled();
          expect(redisService.markMessageProcessing).toHaveBeenCalledWith(
            'reroll:row-9:attempt-1',
            'personality-123',
            'llm-job-123'
          );
          expect(redisService.markMessageProcessing).not.toHaveBeenCalledWith(
            'discord-msg-123',
            expect.anything(),
            expect.anything()
          );
          vi.mocked(redisService.markMessageProcessing).mockResolvedValue(true);
        });

        it('skips a duplicate of the same reroll attempt', async () => {
          vi.mocked(redisService.markMessageProcessing).mockResolvedValueOnce(false);

          const result = await processor.processJob(createMockJob(rerollData(), 'llm-job-123'));

          expect(result.success).toBe(false);
          expect(mockProcessJob).not.toHaveBeenCalled();
        });

        it('releases the reroll lock, not the trigger lock, when processing fails', async () => {
          vi.mocked(redisService.markMessageProcessing).mockResolvedValueOnce(true);
          mockProcessJob.mockRejectedValueOnce(new Error('LLM API timeout'));

          await expect(
            processor.processJob(createMockJob(rerollData(), 'llm-job-123'))
          ).rejects.toThrow('LLM API timeout');

          expect(redisService.releaseMessageLock).toHaveBeenCalledWith(
            'reroll:row-9:attempt-1',
            'personality-123'
          );
        });

        it('locks on an ordinary job under the trigger id, unchanged', async () => {
          const job = createMockJob(
            {
              ...baseLLMJobData,
              context: { ...baseLLMJobData.context, triggerMessageId: 'discord-msg-123' },
            },
            'llm-job-123'
          );

          await processor.processJob(job);

          expect(redisService.markMessageProcessing).toHaveBeenCalledWith(
            'discord-msg-123',
            'personality-123',
            'llm-job-123'
          );
        });
      });

      it('should not check idempotency when triggerMessageId is undefined', async () => {
        const jobDataWithoutTriggerMessageId = {
          ...baseLLMJobData,
          context: { ...baseLLMJobData.context }, // No triggerMessageId
        };
        const job = createMockJob(jobDataWithoutTriggerMessageId, 'llm-job-123');

        await processor.processJob(job);

        expect(redisService.markMessageProcessing).not.toHaveBeenCalled();
      });
    });
  });

  describe('cleanup job results', () => {
    it('should not fail when cleanup throws an error', async () => {
      // Make cleanup throw an error
      vi.mocked(cleanupOldJobResults).mockRejectedValueOnce(new Error('Cleanup failed'));

      vi.mocked(processAudioTranscriptionJob).mockResolvedValue({
        requestId: 'req-audio-123',
        success: true,
        content: 'Test transcript',
      });

      const audioJobData: AudioTranscriptionJobData = {
        requestId: 'req-audio-123',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice.ogg',
          size: 1024,
        },
        context: baseContext,
        responseDestination: baseResponseDestination,
      };
      const job = createMockJob(audioJobData, 'audio-job-123');

      // Should not throw - cleanup errors are non-critical
      const result = await processor.processJob(job);
      expect(result.success).toBe(true);
    });
  });

  describe('persistAndPublishResult - error handling', () => {
    it('should not throw when database persistence fails', async () => {
      vi.mocked(processAudioTranscriptionJob).mockResolvedValue({
        requestId: 'req-audio-123',
        success: true,
        content: 'Test transcript',
      });
      vi.mocked(mockPrisma.jobResult.create).mockRejectedValue(
        new Error('Database connection failed')
      );

      const audioJobData: AudioTranscriptionJobData = {
        requestId: 'req-audio-123',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice.ogg',
          size: 1024,
        },
        context: baseContext,
        responseDestination: baseResponseDestination,
      };
      const job = createMockJob(audioJobData, 'audio-job-123');

      // Should not throw - errors are caught to let BullMQ complete the job
      const result = await processor.processJob(job);
      expect(result.success).toBe(true);
    });

    it('should not throw when Redis publish fails', async () => {
      vi.mocked(processAudioTranscriptionJob).mockResolvedValue({
        requestId: 'req-audio-123',
        success: true,
        content: 'Test transcript',
      });
      vi.mocked(redisService.publishJobResult).mockRejectedValue(
        new Error('Redis connection failed')
      );

      const audioJobData: AudioTranscriptionJobData = {
        requestId: 'req-audio-123',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          name: 'voice.ogg',
          size: 1024,
        },
        context: baseContext,
        responseDestination: baseResponseDestination,
      };
      const job = createMockJob(audioJobData, 'audio-job-123');

      // Should not throw - errors are caught to let BullMQ complete the job
      const result = await processor.processJob(job);
      expect(result.success).toBe(true);
    });
  });
});

describe('deriveByok', () => {
  it('maps isGuestMode: true (system/free key) to byok: false', () => {
    expect(deriveByok(true)).toBe(false);
  });

  it('maps isGuestMode: false (the users own key) to byok: true', () => {
    expect(deriveByok(false)).toBe(true);
  });

  it('maps an absent isGuestMode to byok: null, never false', () => {
    expect(deriveByok(undefined)).toBeNull();
  });
});
