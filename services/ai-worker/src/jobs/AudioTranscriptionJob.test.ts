/**
 * Tests for Audio Transcription Job Processor
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { processAudioTranscriptionJob } from './AudioTranscriptionJob.js';
import type { Job } from 'bullmq';
import type { AudioTranscriptionJobData } from '@tzurot/common-types/types/jobs';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { JobType } from '@tzurot/common-types/constants/queue';
import {
  TimeoutError,
  AudioTooLongError,
  UnsupportedAudioFormatError,
  SttRateLimitError,
} from '@tzurot/common-types/utils/errors';

// Mock transcribeAudio and withRetry
vi.mock('../services/multimodal/AudioProcessor.js', () => ({
  transcribeAudio: vi.fn(),
}));

// Override ONLY withRetry — keep the real RetryError class, which the job's catch
// uses (`error instanceof RetryError`) to unwrap the root cause for failureReason.
vi.mock('../utils/retry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return { ...actual, withRetry: vi.fn() };
});

// Import the mocked modules
import { transcribeAudio } from '../services/multimodal/AudioProcessor.js';
import { withRetry, RetryError } from '../utils/retry.js';
import { MAX_QUEUE_AGE_MS } from '../utils/jobAgeGate.js';
import { AttachmentTooLargeError, MAX_ATTACHMENT_BYTES } from '../utils/attachmentFetch.js';

// Get mocked functions
const mockTranscribeAudio = vi.mocked(transcribeAudio);
const mockWithRetry = vi.mocked(withRetry);

describe('AudioTranscriptionJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: transcribeAudio returns mock result with actualProvider
    mockTranscribeAudio.mockResolvedValue({
      text: 'Mocked transcription text',
      actualProvider: 'voice-engine',
    });

    // Default: withRetry calls the function and returns successful result
    mockWithRetry.mockImplementation(async fn => {
      const value = await fn();
      return {
        value,
        attempts: 1,
        totalTimeMs: 1000,
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('processAudioTranscriptionJob', () => {
    it('should successfully transcribe audio attachment', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-0',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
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
        id: 'audio-test-req-audio-0',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result).toEqual({
        requestId: 'test-req-audio-0',
        success: true,
        content: 'Mocked transcription text',
        attachmentUrl: 'https://example.com/audio.ogg',
        attachmentName: 'audio.ogg',
        provider: 'voice-engine',
        metadata: {
          processingTimeMs: 1000,
          duration: 10,
        },
      });

      expect(mockWithRetry).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          maxAttempts: 3,
          shouldRetry: expect.any(Function),
          operationName: 'Audio transcription (.ogg)',
        })
      );
    });

    it('omits provider field on the result when transcribeAudio returns actualProvider undefined (cache hit)', async () => {
      // The conditional spread `...(actualProvider !== undefined ? { provider } : {})`
      // is its own code path. The transcribeAudio-boundary attribution tests
      // in AudioProcessor.test.ts don't exercise it. This test pins the
      // job-level invariant: cache hits (where the original provider isn't
      // recorded) must NOT carry a `provider` field on the result, so the
      // bot-client-side attribution badge is omitted rather than lying.
      mockTranscribeAudio.mockResolvedValueOnce({
        text: 'Cached transcription text',
        actualProvider: undefined,
      });

      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-cache-hit',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'audio-test-cache-hit',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const result = await processAudioTranscriptionJob(job, { provider: 'mistral' });

      expect(result.success).toBe(true);
      expect(result.content).toBe('Cached transcription text');
      // The key invariant: no `provider` field on cache hits, so the
      // bot-client renders no attribution badge rather than re-claiming the
      // currently-resolved provider over a transcript with unknown provenance.
      expect('provider' in result).toBe(false);
      expect('sttEngine' in result).toBe(false);
      expect('sttVersion' in result).toBe(false);
    });

    it('forwards bypassCache: true to transcribeAudio and returns sttEngine and sttVersion', async () => {
      mockTranscribeAudio.mockResolvedValueOnce({
        text: 'Fresh rerun transcript',
        actualProvider: 'voice-engine',
        sttEngine: 'parakeet-cpp',
        sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      });

      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-bypass-cache',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'api' },
        enforceQuota: true,
        bypassCache: true,
      };
      const job = {
        id: 'audio-test-bypass-cache',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;
      const sttOpts = { provider: 'voice-engine' as const };

      const result = await processAudioTranscriptionJob(job, sttOpts);

      expect(mockTranscribeAudio).toHaveBeenLastCalledWith(
        jobData.attachment,
        sttOpts,
        undefined,
        { userId: 'user-123', requestId: 'test-req-bypass-cache' },
        { bypassCache: true }
      );
      expect(result).toMatchObject({
        success: true,
        content: 'Fresh rerun transcript',
        provider: 'voice-engine',
        sttEngine: 'parakeet-cpp',
        sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      });
    });

    it('should not retry permanent config errors (no STT provider)', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-config-error',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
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
        id: 'audio-config-error',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      mockWithRetry.mockImplementation(async fn => {
        const value = await fn();
        return { value, attempts: 1, totalTimeMs: 100 };
      });

      await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      // Verify shouldRetry callback rejects config errors
      const retryOpts = mockWithRetry.mock.calls[0][1];
      const shouldRetry = retryOpts!.shouldRetry!;
      expect(shouldRetry(new Error('No STT provider available: configure...'))).toBe(false);
      expect(shouldRetry(new Error('fetch failed'))).toBe(true);
      // A plain Error whose message merely mentions a timeout is NOT a typed
      // TimeoutError (name !== 'TimeoutError') → still retryable.
      expect(shouldRetry(new Error('Voice engine request timed out'))).toBe(true);
      // Typed timeout + too-long ARE non-retryable: re-running them just grinds the
      // (now larger) budget for a guaranteed-identical failure.
      expect(shouldRetry(new TimeoutError(1000, 'voice engine request'))).toBe(false);
      expect(shouldRetry(new AudioTooLongError('Audio too long'))).toBe(false);
      expect(shouldRetry(new UnsupportedAudioFormatError('Audio format not recognised'))).toBe(
        false
      );
      expect(
        shouldRetry(new AttachmentTooLargeError(MAX_ATTACHMENT_BYTES + 1, MAX_ATTACHMENT_BYTES))
      ).toBe(false);
      expect(shouldRetry(new SttRateLimitError())).toBe(false);
    });

    it('fails fast on SttRateLimitError without retrying (1 attempt) with failureReason="rate_limited"', async () => {
      const { withRetry: realWithRetry } =
        await vi.importActual<typeof import('../utils/retry.js')>('../utils/retry.js');
      mockWithRetry.mockImplementationOnce(realWithRetry);
      mockTranscribeAudio.mockRejectedValueOnce(new SttRateLimitError());

      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-rate-limited',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://cdn.discordapp.com/voice.ogg',
          name: 'voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'audio-rate-limited', data: jobData } as Job<AudioTranscriptionJobData>;

      vi.useFakeTimers();
      try {
        const promise = processAudioTranscriptionJob(job, { provider: 'voice-engine' });
        await vi.runAllTimersAsync();
        const result = await promise;

        expect(result.success).toBe(false);
        expect(result.failureReason).toBe('rate_limited');
        expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails fast on AttachmentTooLargeError without retrying (1 attempt)', async () => {
      const { withRetry: realWithRetry } =
        await vi.importActual<typeof import('../utils/retry.js')>('../utils/retry.js');
      mockWithRetry.mockImplementationOnce(realWithRetry);
      mockTranscribeAudio.mockRejectedValueOnce(
        new AttachmentTooLargeError(MAX_ATTACHMENT_BYTES + 1, MAX_ATTACHMENT_BYTES)
      );

      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-too-large',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://cdn.discordapp.com/oversized.ogg',
          name: 'oversized.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'audio-too-large', data: jobData } as Job<AudioTranscriptionJobData>;

      vi.useFakeTimers();
      try {
        const promise = processAudioTranscriptionJob(job, { provider: 'voice-engine' });
        await vi.runAllTimersAsync();
        const result = await promise;

        expect(result.success).toBe(false);
        expect(result.failureReason).toBe('too_large');
        expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('tags failureReason="timeout" when the root cause is a TimeoutError', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-timeout',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/long.ogg',
          name: 'long.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 400,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'audio-timeout', data: jobData } as Job<AudioTranscriptionJobData>;

      // withRetry wraps the cause in a RetryError (lastError = the TimeoutError).
      mockWithRetry.mockRejectedValue(
        new RetryError(
          'Audio transcription failed',
          1,
          new TimeoutError(480000, 'voice engine request')
        )
      );

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(false);
      expect(result.failureReason).toBe('timeout');
    });

    it('tags failureReason="too_long" when the root cause is an AudioTooLongError', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-toolong',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/huge.ogg',
          name: 'huge.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 900,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'audio-toolong', data: jobData } as Job<AudioTranscriptionJobData>;

      mockWithRetry.mockRejectedValue(
        new RetryError(
          'Audio transcription failed',
          1,
          new AudioTooLongError('Audio too long (900s).')
        )
      );

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(false);
      expect(result.failureReason).toBe('too_long');
    });

    it('tags failureReason="unsupported_format" when the root cause is an UnsupportedAudioFormatError', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-unsupported-format',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/weird.bin',
          name: 'weird.bin',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 5,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = {
        id: 'audio-unsupported-format',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      mockWithRetry.mockRejectedValue(
        new RetryError(
          'Audio transcription failed',
          1,
          new UnsupportedAudioFormatError('Audio format not recognised')
        )
      );

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(false);
      expect(result.failureReason).toBe('unsupported_format');
    });

    it('tags failureReason="unavailable" for a no-provider failure', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-unavail',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'audio-unavail', data: jobData } as Job<AudioTranscriptionJobData>;

      mockWithRetry.mockRejectedValue(
        new RetryError(
          'Audio transcription failed',
          1,
          new Error('No STT provider available: voice-engine failed')
        )
      );

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(false);
      expect(result.failureReason).toBe('unavailable');
    });

    it('tags failureReason="other" for an unclassified root cause', async () => {
      // The catch-all branch: every other enum value has an explicit test, so
      // this assertion makes classifyFailureReason's coverage exhaustive.
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-other',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
        context: { userId: 'user-123', channelId: 'channel-456' },
        responseDestination: { type: 'discord', channelId: 'channel-456' },
      };
      const job = { id: 'audio-other', data: jobData } as Job<AudioTranscriptionJobData>;

      mockWithRetry.mockRejectedValue(
        new RetryError('Audio transcription failed', 1, new Error('boom'))
      );

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(false);
      expect(result.failureReason).toBe('other');
    });

    it('should use withRetry wrapper for transcription', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-1',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/voice.ogg',
          name: 'voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 4096,
          isVoiceMessage: true,
        },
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
        id: 'audio-test-req-audio-1',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      // Simulate retry succeeding on 2nd attempt
      mockWithRetry.mockImplementation(async fn => {
        const result = await fn();
        return {
          value: result,
          attempts: 2,
          totalTimeMs: 3500,
        };
      });

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(true);
      expect(result.content).toBe('Mocked transcription text');
      expect(result.metadata!.processingTimeMs).toBe(3500);
      expect(mockWithRetry).toHaveBeenCalledTimes(1);
    });

    it('should return failure result when all retries exhausted', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-2',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/failed.ogg',
          name: 'failed.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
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
        id: 'audio-test-req-audio-2',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      // Simulate withRetry failing after all attempts
      mockWithRetry.mockRejectedValue(new Error('STT API timeout after 3 attempts'));

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result).toMatchObject({
        requestId: 'test-req-audio-2',
        success: false,
        error: 'STT API timeout after 3 attempts',
        metadata: {
          processingTimeMs: expect.any(Number),
          duration: undefined,
        },
      });
    });

    it('should reject invalid attachment type (image instead of audio)', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-3',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        } as any, // Type mismatch intentional for test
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
        id: 'audio-test-req-audio-3',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result).toMatchObject({
        requestId: 'test-req-audio-3',
        success: false,
        error: expect.stringContaining('Invalid attachment type'),
        metadata: expect.any(Object),
      });

      // Should NOT call withRetry for invalid input
      expect(mockWithRetry).not.toHaveBeenCalled();
    });

    it('accepts a video/webm attachment flagged as a voice message', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-webm-voice',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/voice-message.ogg',
          name: 'voice-message.ogg',
          contentType: 'video/webm',
          size: 1024,
          isVoiceMessage: true,
          duration: 5.2,
        },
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
        id: 'audio-test-req-audio-webm-voice',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(true);
      expect(result).not.toMatchObject({
        error: expect.stringContaining('Invalid attachment type'),
      });
      expect(mockWithRetry).toHaveBeenCalled();
    });

    it('rejects a video/webm attachment that is not flagged as a voice message', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-webm-novoice',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/clip.webm',
          name: 'clip.webm',
          contentType: 'video/webm',
          size: 1024,
        },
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
        id: 'audio-test-req-audio-webm-novoice',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result).toMatchObject({
        requestId: 'test-req-audio-webm-novoice',
        success: false,
        error: expect.stringContaining('Invalid attachment type'),
        metadata: expect.any(Object),
      });

      // Should NOT call withRetry for invalid input
      expect(mockWithRetry).not.toHaveBeenCalled();
    });

    it('should accept voice message attachments', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-4',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/voice.ogg',
          name: 'voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 8192,
          isVoiceMessage: true,
          duration: 45,
        },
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
        id: 'audio-test-req-audio-4',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(true);
      expect(result.content).toBe('Mocked transcription text');
      expect(mockWithRetry).toHaveBeenCalled();
    });

    it('should pass elevenlabsApiKey to transcribeAudio when provided', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-key',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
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
        id: 'audio-test-key',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const testApiKey = 'el-test-key-123';
      const sttOpts = { provider: 'elevenlabs' as const, apiKey: testApiKey };
      await processAudioTranscriptionJob(job, sttOpts);

      // Verify withRetry was called with a function that passes the key and omits quota context by default
      expect(mockWithRetry).toHaveBeenCalledTimes(1);
      const retryFn = mockWithRetry.mock.calls[0][0];
      await retryFn();
      expect(mockTranscribeAudio).toHaveBeenCalledWith(
        jobData.attachment,
        sttOpts,
        undefined,
        undefined
      );
    });

    it('passes the resolved STT options and payer quota context when enforceQuota is true', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-nokey',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
        context: {
          userId: 'user-123',
          payerUserId: 'payer-999',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
        enforceQuota: true,
      };

      const job = {
        id: 'audio-test-nokey',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      const sttOpts = { provider: 'voice-engine' as const };
      await processAudioTranscriptionJob(job, sttOpts);

      // Verify withRetry was called with a function that forwards opts + payer quota context
      expect(mockWithRetry).toHaveBeenCalledTimes(1);
      const retryFn = mockWithRetry.mock.calls[0][0];
      await retryFn();
      expect(mockTranscribeAudio).toHaveBeenCalledWith(jobData.attachment, sttOpts, undefined, {
        userId: 'payer-999',
        requestId: 'test-req-audio-nokey',
      });
    });

    it('omits quotaContext (passes undefined) when enforceQuota is false or omitted', async () => {
      const baseJobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-exempt',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
          duration: 10,
        },
        context: {
          userId: 'user-123',
          channelId: 'channel-456',
        },
        responseDestination: {
          type: 'discord',
          channelId: 'channel-456',
        },
      };
      const sttOpts = { provider: 'voice-engine' as const };

      await processAudioTranscriptionJob(
        { id: 'audio-exempt-omitted', data: baseJobData } as Job<AudioTranscriptionJobData>,
        sttOpts
      );
      expect(mockTranscribeAudio).toHaveBeenLastCalledWith(
        baseJobData.attachment,
        sttOpts,
        undefined,
        undefined
      );

      mockTranscribeAudio.mockClear();
      await processAudioTranscriptionJob(
        {
          id: 'audio-exempt-false',
          data: { ...baseJobData, enforceQuota: false },
        } as Job<AudioTranscriptionJobData>,
        sttOpts
      );
      expect(mockTranscribeAudio).toHaveBeenLastCalledWith(
        baseJobData.attachment,
        sttOpts,
        undefined,
        undefined
      );
    });

    describe('queue-age gate', () => {
      // Pinned clock per project standard (02-code-standards.md "Fake Timers
      // ALWAYS Use"). The other tests in this file don't depend on Date.now(),
      // so the fake-timer setup lives only in this nested describe to avoid
      // affecting the rest of the suite. `toFake: ['Date']` keeps setTimeout
      // real so any retry-path code in the call chain still resolves naturally.
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-04-24T12:00:00Z'));
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('should throw ExpiredJobError when queue-age exceeds threshold', async () => {
        const jobData: AudioTranscriptionJobData = {
          requestId: 'test-req-expired',
          jobType: JobType.AudioTranscription,
          attachment: {
            url: 'https://cdn.discordapp.com/expired.ogg',
            name: 'expired.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 2048,
            duration: 10,
          },
          context: { userId: 'user-123', channelId: 'channel-456' },
          responseDestination: { type: 'discord', channelId: 'channel-456' },
        };

        // +1 min past the threshold so the test pins "just-over" rather than
        // a hardcoded "way over" value. Survives MAX_QUEUE_AGE_MS tuning.
        const justOverThreshold = Date.now() - MAX_QUEUE_AGE_MS - 60_000;
        const job = {
          id: 'audio-test-expired',
          data: jobData,
          timestamp: justOverThreshold,
        } as Job<AudioTranscriptionJobData>;

        await expect(
          processAudioTranscriptionJob(job, { provider: 'voice-engine' })
        ).rejects.toThrow(/likely expired/);
        // Load-bearing: gate must fire BEFORE any transcription work. Neither
        // withRetry nor transcribeAudio should have been called.
        expect(mockWithRetry).not.toHaveBeenCalled();
        expect(mockTranscribeAudio).not.toHaveBeenCalled();
      });
    });

    it('should throw on invalid job data (Zod validation failure)', async () => {
      const invalidJobData = {
        requestId: 'test-req-invalid',
        // Missing jobType, attachment, context, responseDestination
      };

      const job = {
        id: 'audio-test-invalid',
        data: invalidJobData,
      } as Job<AudioTranscriptionJobData>;

      await expect(processAudioTranscriptionJob(job, { provider: 'voice-engine' })).rejects.toThrow(
        'Audio transcription job validation failed'
      );

      // Should NOT attempt transcription for invalid payloads
      expect(mockWithRetry).not.toHaveBeenCalled();
    });

    it('should include retry metadata in result', async () => {
      const jobData: AudioTranscriptionJobData = {
        requestId: 'test-req-audio-5',
        jobType: JobType.AudioTranscription,
        attachment: {
          url: 'https://example.com/audio.mp3',
          name: 'audio.mp3',
          contentType: CONTENT_TYPES.AUDIO_MP3,
          size: 4096,
          duration: 30,
        },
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
        id: 'audio-test-req-audio-5',
        data: jobData,
      } as Job<AudioTranscriptionJobData>;

      // Simulate 3 attempts with total time
      mockWithRetry.mockImplementation(async fn => {
        const result = await fn();
        return {
          value: result,
          attempts: 3,
          totalTimeMs: 6500,
        };
      });

      const result = await processAudioTranscriptionJob(job, { provider: 'voice-engine' });

      expect(result.success).toBe(true);
      expect(result.metadata!.processingTimeMs).toBe(6500);
      expect(result.metadata!.duration).toBe(30);
    });
  });
});
