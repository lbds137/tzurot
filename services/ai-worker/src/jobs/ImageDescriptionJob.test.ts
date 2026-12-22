/**
 * Tests for Image Description Job Processor
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { processImageDescriptionJob } from './ImageDescriptionJob.js';
import type { Job } from 'bullmq';
import type { ImageDescriptionJobData } from '@tzurot/common-types/types/jobs';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { JobType } from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';

// Mirrors the module-level constant in ImageDescriptionJob.ts. Intentionally
// kept as a copy so the test asserts the expected *contract* (vision uses 2
// attempts) rather than coupling to the implementation's internal name.
const VISION_MAX_ATTEMPTS = 2;
import type { ApiKeyResolver } from '../services/ApiKeyResolver.js';

// Mock describeImage, withRetry, and shouldRetryError
vi.mock('../services/MultimodalProcessor.js', () => ({
  describeImage: vi.fn(),
}));

// Phase-4: with an apiKeyResolver present, the job routes to describeImageWithFallback
// (the vision fallback loop) instead of the single-model describeImage under withRetry.
// The loop's per-tier auth resolution (guest/BYOK/downgrade/fail-fast) is covered by
// describeImageWithFallback.test.ts + visionAuthResolver.test.ts, so mock it here and
// assert only that the job forwards the correct visionAuth INPUTS bundle and that the
// wrapper's returned description flows into the job result.
vi.mock('../services/multimodal/describeImageWithFallback.js', () => ({
  describeImageWithFallback: vi.fn(),
}));

vi.mock('../utils/retry.js', () => ({
  withRetry: vi.fn(),
}));

vi.mock('../utils/apiErrorParser.js', () => ({
  shouldRetryError: vi.fn((_error: unknown) => true),
  getErrorLogContext: vi.fn((_error: unknown) => ({})),
}));

// Stub redis.js so nothing on the legacy no-resolver path (which reaches the real
// `describeImage` → `selectVisionModel`) hits a real Redis client at test time.
// `checkModelVisionSupport` is reached transitively via selectVisionModel — default
// it to false so the no-visionModel-override legacy test falls through to the
// fallback model. Thunks defer reference resolution past hoisting. (The
// resolver-present tests mock describeImageWithFallback, so they never reach here.)
const mockStoreFailure = vi.fn();
const mockCheckModelVisionSupport = vi.fn().mockResolvedValue(false);
vi.mock('../redis.js', () => ({
  visionDescriptionCache: {
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
    storeFailure: (...args: unknown[]) => mockStoreFailure(...args),
  },
  visionFallbackQuota: {
    tryConsume: () => Promise.resolve(true),
  },
  checkModelVisionSupport: (...args: unknown[]) => mockCheckModelVisionSupport(...args),
}));

// Shared logger spies (hoisted so they exist when the module under test calls createLogger).
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

// Import the mocked modules
import { describeImage } from '../services/MultimodalProcessor.js';
import { VISION_ATTACHMENT_CONCURRENCY } from '../services/multimodal/constants.js';
import { withRetry } from '../utils/retry.js';
import { describeImageWithFallback } from '../services/multimodal/describeImageWithFallback.js';

// Get mocked functions
const mockDescribeImage = vi.mocked(describeImage);
const mockWithRetry = vi.mocked(withRetry);
const mockDescribeImageWithFallback = vi.mocked(describeImageWithFallback);

describe('ImageDescriptionJob', () => {
  const mockPersonality: LoadedPersonality = {
    id: 'test-personality',
    name: 'Test',
    displayName: 'Test Personality',
    slug: 'test',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'Test prompt',
    model: 'gpt-4-vision-preview',
    provider: 'openrouter',
    visionModel: 'gpt-4-vision-preview',
    temperature: 0.7,
    maxTokens: 1000,
    contextWindowTokens: 100000,
    characterInfo: 'Test character',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Default: describeImage returns mock description
    mockDescribeImage.mockResolvedValue('Mocked image description');

    // Default: the fallback loop (resolver-present path) returns a description.
    mockDescribeImageWithFallback.mockResolvedValue({
      description: 'Fallback loop description',
      attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
    });

    // Default: withRetry calls the function and returns successful result
    mockWithRetry.mockImplementation(async fn => {
      const value = await fn();
      return {
        value,
        attempts: 1,
        totalTimeMs: 2000,
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('processImageDescriptionJob', () => {
    it('should successfully describe single image', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const result = await processImageDescriptionJob(job);

      expect(result).toEqual({
        requestId: 'test-req-image',
        success: true,
        descriptions: [
          {
            url: 'https://example.com/image1.png',
            description: 'Mocked image description',
          },
        ],
        metadata: {
          processingTimeMs: expect.any(Number),
          imageCount: 1,
          failedCount: 0,
        },
      });

      expect(mockWithRetry).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          maxAttempts: VISION_MAX_ATTEMPTS,
          globalTimeoutMs: TIMEOUTS.VISION_MODEL * VISION_MAX_ATTEMPTS,
          operationName: 'Image description (.png)',
          shouldRetry: expect.any(Function),
          // Telemetry hook — guards against silent regression of errorCategory
          // enrichment in failure logs.
          getErrorContext: expect.any(Function),
        })
      );
    });

    it('should process multiple images in parallel', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-multi',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
          {
            url: 'https://example.com/image2.jpg',
            name: 'image2.jpg',
            contentType: CONTENT_TYPES.IMAGE_JPG,
            size: 2048,
          },
          {
            url: 'https://example.com/image3.webp',
            name: 'image3.webp',
            contentType: CONTENT_TYPES.IMAGE_WEBP,
            size: 1536,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image-multi',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      // Return different descriptions for each image
      let callCount = 0;
      mockWithRetry.mockImplementation(async fn => {
        await fn();
        callCount++;
        return {
          value: `Description ${callCount}`,
          attempts: 1,
          totalTimeMs: 2000,
        };
      });

      mockDescribeImage.mockImplementation(async attachment => {
        if (attachment.name === 'image1.png') return 'Description 1';
        if (attachment.name === 'image2.jpg') return 'Description 2';
        if (attachment.name === 'image3.webp') return 'Description 3';
        return 'Unknown';
      });

      const result = await processImageDescriptionJob(job);

      expect(result.success).toBe(true);
      expect(result.descriptions).toHaveLength(3);
      expect(result.descriptions![0].url).toBe('https://example.com/image1.png');
      expect(result.descriptions![1].url).toBe('https://example.com/image2.jpg');
      expect(result.descriptions![2].url).toBe('https://example.com/image3.webp');
      expect(result.metadata!.imageCount).toBe(3);

      // Should call withRetry once per image (parallel processing)
      expect(mockWithRetry).toHaveBeenCalledTimes(3);
    });

    it('should use withRetry wrapper for each image', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-retry',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image-retry',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      // Simulate retry succeeding on 2nd attempt
      mockWithRetry.mockImplementation(async fn => {
        const result = await fn();
        return {
          value: result,
          attempts: 2,
          totalTimeMs: 4500,
        };
      });

      const result = await processImageDescriptionJob(job);

      expect(result.success).toBe(true);
      expect(result.descriptions![0].description).toBe('Mocked image description');
      expect(mockWithRetry).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          maxAttempts: VISION_MAX_ATTEMPTS,
        })
      );
    });

    it('should return failure result when all retries exhausted', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-fail',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/failed.png',
            name: 'failed.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image-fail',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      // Simulate withRetry failing after all attempts
      mockWithRetry.mockRejectedValue(new Error('Vision model timeout after 3 attempts'));

      const result = await processImageDescriptionJob(job);

      // With graceful degradation, when ALL images fail, we return error with details
      expect(result.requestId).toBe('test-req-image-fail');
      expect(result.success).toBe(false);
      expect(result.error).toContain('All images failed processing');
      expect(result.error).toContain('Details:'); // Enhanced error includes failure details
    });

    it('reports a failed attachment by URL shape in the log and the returned error, never the raw URL', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-shape',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://cdn.discordapp.com/attachments/111/222/SENTINEL_FILE.png?hm=SENTINEL_HM',
            name: 'SENTINEL_FILE.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-image-shape',
        data: jobData,
      } as Job<ImageDescriptionJobData>;
      mockWithRetry.mockRejectedValue(new Error('Vision model timeout after 3 attempts'));

      const result = await processImageDescriptionJob(job);

      const shape = 'cdn.discordapp.com/attachments/111/222';
      expect(result.error).toContain(`${shape}: Vision model timeout`);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          failureDetails: expect.stringContaining(`${shape}: Vision model timeout`),
        }),
        'All image descriptions failed'
      );
      const logged = JSON.stringify([
        ...mockLogger.error.mock.calls,
        ...mockLogger.warn.mock.calls,
      ]);
      for (const sentinel of ['SENTINEL_FILE', 'SENTINEL_HM']) {
        expect(logged).not.toContain(sentinel);
        expect(result.error).not.toContain(sentinel);
      }
    });

    it('should reject invalid attachment type (audio instead of image)', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-invalid',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/audio.ogg',
            name: 'audio.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 2048,
          } as any, // Type mismatch intentional for test
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image-invalid',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const result = await processImageDescriptionJob(job);

      expect(result).toMatchObject({
        requestId: 'test-req-image-invalid',
        success: false,
        error: expect.stringContaining('Invalid attachment type'),
        metadata: expect.any(Object),
      });

      // Should NOT call withRetry for invalid input
      expect(mockWithRetry).not.toHaveBeenCalled();
    });

    it('should reject if any attachment is invalid (mixed types)', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-mixed',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
          {
            url: 'https://example.com/audio.ogg',
            name: 'audio.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 2048,
          } as any, // Invalid
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image-mixed',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const result = await processImageDescriptionJob(job);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid attachment type');
      expect(mockWithRetry).not.toHaveBeenCalled();
    });

    it('should handle partial failures in parallel processing', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-partial',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
          {
            url: 'https://example.com/image2.png',
            name: 'image2.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-image-partial',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      // First image succeeds, second fails
      let callCount = 0;
      mockWithRetry.mockImplementation(async fn => {
        callCount++;
        if (callCount === 1) {
          const result = await fn();
          return {
            value: result,
            attempts: 1,
            totalTimeMs: 2000,
          };
        } else {
          throw new Error('Vision model error');
        }
      });

      mockDescribeImage.mockResolvedValue('Success description');

      const result = await processImageDescriptionJob(job);

      // With graceful degradation, job succeeds with partial results
      expect(result.success).toBe(true);
      expect(result.descriptions).toHaveLength(1); // Only successful image
      expect(result.descriptions![0].url).toBe('https://example.com/image1.png');
      expect(result.metadata!.imageCount).toBe(1);
      expect(result.metadata!.failedCount).toBe(1); // Track failures
    });

    it('counts placeholder-shaped descriptions into failedCount (C2b-3: the wired path never throws)', async () => {
      // The fallback loop renders failures as '[Image ...' placeholder content
      // with success: true — without placeholder counting, failedCount pins at
      // 0 and failure-rate monitoring goes silent. Placeholder-as-content
      // stays; only the signal is restored.
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-placeholder',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/broken.png',
            name: 'broken.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'image-test-placeholder', data: jobData } as Job<ImageDescriptionJobData>;
      mockDescribeImage.mockResolvedValue(
        '[Image "broken.png" unavailable: the vision model could not process it]'
      );

      const result = await processImageDescriptionJob(job);

      expect(result.success).toBe(true); // user-facing behavior unchanged
      expect(result.descriptions).toHaveLength(1); // placeholder still ships as content
      expect(result.metadata!.failedCount).toBe(1); // ...but the signal fires
    });

    it('counts a placeholder from the RESOLVER-WIRED path into failedCount (C2b-3 motivating path)', async () => {
      // The fallback loop renders failures as placeholder content — this is
      // the exact production path whose signal was muted (the legacy-path
      // variant of this test lives above).
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-wired-placeholder',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/broken2.png',
            name: 'broken2.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-wired-placeholder',
        data: jobData,
      } as Job<ImageDescriptionJobData>;
      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: '[Image "broken2.png" unavailable: all vision routes failed]',
        attribution: null,
      });

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(result.success).toBe(true); // placeholder still ships as content
      expect(result.metadata!.failedCount).toBe(1); // ...and the signal fires on THIS path
    });

    it('routes to describeImageWithFallback with the guest userId in the visionAuth bundle', async () => {
      // Phase-4: with a resolver present, the job hands the auth INPUTS to the
      // fallback loop. The genuine-guest → free-model-on-system-key resolution now
      // lives inside the loop (covered by describeImageWithFallback.test.ts +
      // visionAuthResolver.test.ts); here we assert only that the bundle is forwarded.
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-guest-mode',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'guest-user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-guest-mode',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      // The single-model path (describeImage under withRetry) is NOT used when a
      // resolver is present — the fallback loop owns the call.
      expect(mockWithRetry).not.toHaveBeenCalled();
      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(1);
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({
          personality: mockPersonality,
          mainProvider: undefined,
          mainApiKey: undefined,
          isGuestMode: false,
          userId: 'guest-user-123',
          apiKeyResolver: mockApiKeyResolver,
        }),
        expect.objectContaining({
          loggingContext: expect.objectContaining({ userId: 'guest-user-123' }),
        })
      );

      // The wrapper's returned description flows into the job result.
      expect(result.success).toBe(true);
      expect(result.descriptions).toEqual([
        { url: 'https://example.com/image1.png', description: 'Fallback loop description' },
      ]);
    });

    it('derives genuine guest-ness from the resolver and forwards piggyback eligibility', async () => {
      // `composeWalkTiers` gates the guest piggyback vision tier on isGuestMode + userId +
      // requestId together, so all three must survive the hop from the resolver-wired auth
      // path into the fallback loop for a guest's own current-message image to be eligible.
      // Asserting them as a set is what pins that: any one of them dropped or hardcoded
      // silently makes the tier unreachable here while every other assertion still passes.
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-genuine-guest',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'genuine-guest-999', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-genuine-guest',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn().mockResolvedValue(null),
        resolveApiKey: vi.fn().mockResolvedValue({
          apiKey: 'system-sentinel-key',
          source: 'system',
          provider: 'openrouter',
          userId: 'genuine-guest-999',
          isGuestMode: true,
        }),
      } as unknown as ApiKeyResolver;

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockApiKeyResolver.resolveApiKey).toHaveBeenCalledWith(
        'genuine-guest-999',
        'openrouter'
      );
      expect(mockApiKeyResolver.tryResolveUserKey).toHaveBeenCalledWith(
        'genuine-guest-999',
        'zai-coding'
      );
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({
          isGuestMode: true,
          userId: 'genuine-guest-999',
          requestId: 'test-req-genuine-guest',
        }),
        expect.anything()
      );
      expect(result.success).toBe(true);
    });

    it("resolves a reroll's guest mode and vision auth as the payer", async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-reroll-payer',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'author-111', channelId: 'channel-456', payerUserId: 'operator-999' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-reroll-payer',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn().mockResolvedValue(null),
        resolveApiKey: vi.fn().mockResolvedValue({
          apiKey: 'system-sentinel-key',
          source: 'system',
          provider: 'openrouter',
          userId: 'operator-999',
          isGuestMode: true,
        }),
      } as unknown as ApiKeyResolver;

      await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockApiKeyResolver.resolveApiKey).toHaveBeenCalledWith('operator-999', 'openrouter');
      expect(mockApiKeyResolver.tryResolveUserKey).toHaveBeenCalledWith(
        'operator-999',
        'zai-coding'
      );
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({ userId: 'operator-999' }),
        expect.anything()
      );
    });

    it('is not a guest when a z.ai key-holder without an OpenRouter key resolves onto the system key', async () => {
      // House definition of guest is "no key in ANY chat-capable provider" (CHAT_CAPABLE_PROVIDERS
      // = OpenRouter + ZaiCoding). A user with a z.ai BYOK key but no OpenRouter key resolves the
      // OpenRouter lookup onto the system key (isGuestMode: true from that probe alone), but the
      // ZaiCoding probe finding a real key must override that to isGuestMode: false.
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-zai-only',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'zai-only-user-321', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-zai-only',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn().mockResolvedValue('zai-coding-user-key'),
        resolveApiKey: vi.fn().mockResolvedValue({
          apiKey: 'system-sentinel-key',
          source: 'system',
          provider: 'openrouter',
          userId: 'zai-only-user-321',
          isGuestMode: true,
        }),
      } as unknown as ApiKeyResolver;

      await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockApiKeyResolver.tryResolveUserKey).toHaveBeenCalledWith(
        'zai-only-user-321',
        'zai-coding'
      );
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({ isGuestMode: false, userId: 'zai-only-user-321' }),
        expect.anything()
      );
    });

    it('keeps an authenticated user out of the piggyback tier', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-authed-user',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'authed-user-777', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-authed-user',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn().mockResolvedValue({
          apiKey: 'user-own-key',
          source: 'user',
          provider: 'openrouter',
          userId: 'authed-user-777',
          isGuestMode: false,
        }),
      } as unknown as ApiKeyResolver;

      await processImageDescriptionJob(job, mockApiKeyResolver);

      // The OpenRouter probe alone proves not-guest, so the short-circuit must skip the
      // ZaiCoding probe entirely for the common authenticated case.
      expect(mockApiKeyResolver.tryResolveUserKey).not.toHaveBeenCalled();
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({ isGuestMode: false, userId: 'authed-user-777' }),
        expect.anything()
      );
    });

    it('routes empty-key user-source resolution through provenanceFromResolution (none → free tier) and probes ZaiCoding', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-empty-user-key',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'empty-key-user', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-empty-user-key',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn().mockResolvedValue(null),
        resolveApiKey: vi.fn().mockResolvedValue({
          apiKey: '',
          source: 'user',
          provider: 'openrouter',
          userId: 'empty-key-user',
          isGuestMode: false,
        }),
      } as unknown as ApiKeyResolver;

      await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockApiKeyResolver.tryResolveUserKey).toHaveBeenCalledWith(
        'empty-key-user',
        'zai-coding'
      );
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({ isGuestMode: true, userId: 'empty-key-user' }),
        expect.anything()
      );
    });

    it('degrades to isGuestMode: false when the guest-mode lookup throws', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-lookup-throws',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'no-key-anywhere-user', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'image-test-req-lookup-throws',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn().mockRejectedValue(new Error('NoApiKeyAvailableError')),
      } as unknown as ApiKeyResolver;

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      // The job completes rather than failing when guest-mode derivation throws.
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({ isGuestMode: false, userId: 'no-key-anywhere-user' }),
        expect.anything()
      );
      expect(result.success).toBe(true);
    });

    it('routes BYOK users to describeImageWithFallback with the auth INPUTS bundle', async () => {
      // Phase-4: the BYOK "use the user key on the vision provider" decision moved
      // into the loop's per-tier resolveVisionAuth. The job just forwards the inputs.
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-byok-mode',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'byok-user-456',
          channelId: 'channel-789',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-789',
        },
      };

      const job = {
        id: 'image-test-req-byok-mode',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: 'BYOK description',
        attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
      });

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(1);
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        expect.objectContaining({
          userId: 'byok-user-456',
          isGuestMode: false,
          apiKeyResolver: mockApiKeyResolver,
        }),
        expect.objectContaining({
          loggingContext: expect.objectContaining({ userId: 'byok-user-456' }),
        })
      );
      // Legacy single-model path is not taken.
      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(result.descriptions).toEqual([
        { url: 'https://example.com/image1.png', description: 'BYOK description' },
      ]);
    });

    it('anchors admission on parentRequestId (bare message id) when present', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'bare-req-123-image',
        parentRequestId: 'bare-req-123',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'byok-user-456',
          channelId: 'channel-789',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-789',
        },
      };

      const job = {
        id: 'image-bare-req-123',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: 'anchored description',
        attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
      });

      await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ requestId: 'bare-req-123' }),
        expect.anything()
      );
    });

    it('falls back to requestId (suffixed) when parentRequestId is absent', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'bare-req-456-image',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'byok-user-456',
          channelId: 'channel-789',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-789',
        },
      };

      const job = {
        id: 'image-bare-req-456',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: 'fallback-anchored description',
        attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
      });

      await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ requestId: 'bare-req-456-image' }),
        expect.anything()
      );
    });

    it('passes a z.ai-vision personality through to describeImageWithFallback untouched', async () => {
      // Phase-4: provider detection from the visionModel name moved into the loop's
      // per-tier resolveVisionAuth (covered by describeImageWithFallback.test.ts +
      // visionAuthResolver.test.ts). The job's contract is that it forwards the
      // personality — which carries the z.ai `visionModel` that drives detection —
      // to the loop unmodified, rather than pre-detecting the provider itself.
      const zaiVisionPersonality = { ...mockPersonality, visionModel: 'glm-5v' };
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-zai-vision',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: zaiVisionPersonality,
        context: { userId: 'user-zai', channelId: 'channel-1' },
        responseDestination: { type: 'discord', channelId: 'channel-1' },
      };
      const job = { id: 'image-zai', data: jobData } as Job<ImageDescriptionJobData>;
      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;

      await processImageDescriptionJob(job, mockApiKeyResolver);

      // The personality (with visionModel='glm-5v') is forwarded both as the
      // top-level argument and inside the visionAuth bundle, so the loop can detect
      // the ZaiCoding provider itself.
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        zaiVisionPersonality,
        expect.objectContaining({
          personality: zaiVisionPersonality,
          userId: 'user-zai',
          apiKeyResolver: mockApiKeyResolver,
        }),
        expect.anything()
      );
    });

    it('passes a no-override personality through to describeImageWithFallback for loop-side fallback detection', async () => {
      // With no visionModel override, the loop composes its own tiers and detects the
      // provider from the resolved fallback model — that logic lives in the loop, not
      // the job. Here we assert only that the job forwards the personality + inputs.
      const noOverridePersonality = {
        ...mockPersonality,
        visionModel: '',
        model: 'glm-5.1',
      };
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-fallback',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: noOverridePersonality,
        context: { userId: 'user-fallback', channelId: 'channel-1' },
        responseDestination: { type: 'discord', channelId: 'channel-1' },
      };
      const job = { id: 'image-fb', data: jobData } as Job<ImageDescriptionJobData>;
      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;

      await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        noOverridePersonality,
        expect.objectContaining({
          personality: noOverridePersonality,
          userId: 'user-fallback',
          apiKeyResolver: mockApiKeyResolver,
        }),
        expect.anything()
      );
    });

    it('forwards a downgrade-eligible user to describeImageWithFallback (loop owns the downgrade)', async () => {
      // Phase-4: the broad-free-fallback downgrade (authenticated user lacking the
      // vision-provider key → free model on the system key) is a per-tier decision
      // inside the loop's resolveVisionAuth, covered by describeImageWithFallback.test.ts
      // + visionAuthResolver.test.ts. The job just forwards the inputs bundle and
      // surfaces whatever the loop returns.
      const downgradePersonality = { ...mockPersonality, visionModel: 'glm-5v' };
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-free-fallback',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        // visionModel is a z.ai model → vision provider is ZaiCoding, which the
        // user lacks a key for; the loop downgrades internally.
        personality: downgradePersonality,
        context: { userId: 'auth-user-no-zai-key', channelId: 'channel-1' },
        responseDestination: { type: 'discord', channelId: 'channel-1' },
      };
      const job = {
        id: 'image-free-fallback',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: 'Downgraded free-model description',
        attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
      });

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      // The loop is invoked with the raw inputs bundle carrying the resolver + userId;
      // the personality (with its z.ai visionModel) is passed through untouched so the
      // loop can compose + downgrade its own tiers.
      expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(1);
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        downgradePersonality,
        expect.objectContaining({
          personality: downgradePersonality,
          userId: 'auth-user-no-zai-key',
          isGuestMode: false,
          apiKeyResolver: mockApiKeyResolver,
        }),
        expect.objectContaining({
          loggingContext: expect.objectContaining({ userId: 'auth-user-no-zai-key' }),
        })
      );
      // The legacy single-model path is not taken.
      expect(mockWithRetry).not.toHaveBeenCalled();
      expect(mockDescribeImage).not.toHaveBeenCalled();

      // The loop's returned description flows into the job result.
      expect(result.success).toBe(true);
      expect(result.descriptions).toEqual([
        { url: 'https://example.com/image1.png', description: 'Downgraded free-model description' },
      ]);
    });

    it('flows the wrapper’s auth-exhaustion placeholder into the job result as a description', async () => {
      // Phase-4: the removed job-level buildFailFastResult short-circuit moved into
      // the loop — describeImageWithFallback renders the "configure your key"
      // placeholder on auth-exhaustion (covered by describeImageWithFallback.test.ts).
      // At the job boundary, that placeholder string is a valid description and must
      // flow into the result. Mock the wrapper returning the placeholder and assert
      // it lands as a successful description.
      const placeholder =
        '[Image unavailable: your API key was rejected — check /settings apikey set for the vision provider key]';
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-fail-fast',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: { userId: 'auth-user-no-keys-at-all', channelId: 'channel-1' },
        responseDestination: { type: 'discord', channelId: 'channel-1' },
      };
      const job = {
        id: 'image-failfast',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: placeholder,
        attribution: null,
      });

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      // The loop was invoked and its placeholder became the image's description.
      expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      expect(result.descriptions).toHaveLength(1);
      expect(result.descriptions?.[0]?.description).toContain('check /settings apikey set');
      // The legacy single-model path is not taken when a resolver is present.
      expect(mockWithRetry).not.toHaveBeenCalled();
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('does not throw when the wrapper degrades transiently (placeholder flows through)', async () => {
      // A transient resolver failure used to be caught by the job's fail-fast branch;
      // it's now caught inside the loop (never throws, returns a placeholder). The job
      // just surfaces whatever the loop returns.
      const placeholder =
        '[Image unavailable: your API key was rejected — check /settings apikey set for the vision provider key]';
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-resolver-fail',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-error',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-resolver-fail',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const mockApiKeyResolver = {
        tryResolveUserKey: vi.fn(),
        resolveApiKey: vi.fn(),
      } as unknown as ApiKeyResolver;
      mockDescribeImageWithFallback.mockResolvedValue({
        description: placeholder,
        attribution: null,
      });

      const result = await processImageDescriptionJob(job, mockApiKeyResolver);

      expect(result.success).toBe(true);
      expect(result.descriptions?.[0]?.description).toContain('check /settings apikey set');
      expect(mockWithRetry).not.toHaveBeenCalled();
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('should pass skipNegativeCache: true to describeImage within retry loop', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-skip-cache',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-skip-cache',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      await processImageDescriptionJob(job);

      // Execute the retry function to verify describeImage receives skipNegativeCache
      const retryFn = mockWithRetry.mock.calls[0][0];
      await retryFn();
      expect(mockDescribeImage).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image1.png' }),
        mockPersonality,
        false,
        undefined,
        expect.objectContaining({
          skipNegativeCache: true,
          loggingContext: expect.objectContaining({ jobId: 'image-test-req-skip-cache' }),
        })
      );
    });

    it('should pass globalTimeoutMs to withRetry', async () => {
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-timeout',
        jobType: JobType.ImageDescription,
        attachments: [
          {
            url: 'https://example.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ],
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };

      const job = {
        id: 'image-test-req-timeout',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      await processImageDescriptionJob(job);

      expect(mockWithRetry).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          globalTimeoutMs: TIMEOUTS.VISION_MODEL * VISION_MAX_ATTEMPTS,
        })
      );
    });

    it('keeps at most VISION_ATTACHMENT_CONCURRENCY images in flight and returns results in input order', async () => {
      // Each describeImage call parks until released, so the in-flight count is observable.
      const release: Array<() => void> = [];
      let inFlight = 0;
      let maxInFlight = 0;
      mockDescribeImage.mockImplementation(
        attachment =>
          new Promise<string>(resolve => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            release.push(() => {
              inFlight--;
              resolve(`Description ${attachment.name}`);
            });
          })
      );

      const attachments = Array.from({ length: 10 }, (_, i) => ({
        url: `https://example.com/img${i}.png`,
        name: `img${i}.png`,
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 1024,
      }));
      const jobData: ImageDescriptionJobData = {
        requestId: 'test-req-image-bound',
        jobType: JobType.ImageDescription,
        attachments,
        personality: mockPersonality,
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };
      const job = {
        id: 'image-test-req-image-bound',
        data: jobData,
      } as Job<ImageDescriptionJobData>;

      const pending = processImageDescriptionJob(job);

      for (let i = 0; i < 50; i++) {
        await Promise.resolve();
      }
      expect(release).toHaveLength(VISION_ATTACHMENT_CONCURRENCY);

      while (release.length > 0) {
        release.shift()?.();
        for (let i = 0; i < 50; i++) {
          await Promise.resolve();
        }
      }

      const result = await pending;
      expect(maxInFlight).toBe(VISION_ATTACHMENT_CONCURRENCY);
      expect(mockDescribeImage).toHaveBeenCalledTimes(10);
      expect(result.success).toBe(true);
      expect(result.descriptions!.map(d => d.url)).toEqual(attachments.map(a => a.url));
      expect(result.descriptions!.map(d => d.description)).toEqual(
        attachments.map(a => `Description ${a.name}`)
      );
    });
  });
});
