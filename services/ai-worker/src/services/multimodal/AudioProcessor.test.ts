/**
 * Tests for Audio Processor
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { transcribeAudio, fetchAudioBuffer } from './AudioProcessor.js';
import { AttachmentTooLargeError } from '../../utils/attachmentFetch.js';
import { VoiceEngineError } from '../voice/VoiceEngineClient.js';
import { runWithFakeTimers } from '../../test/fakeTimers.js';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import {
  TimeoutError,
  AudioTooLongError,
  UnsupportedAudioFormatError,
  SttRateLimitError,
} from '@tzurot/common-types/utils/errors';
import {
  hexToArrayBuffer,
  CHROMIUM_AUDIO_WEBM_PREFIX_HEX,
} from '../../test/mocks/fixtures/webmHeaders.js';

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

// Create mock functions
const mockVoiceTranscriptCacheGet = vi.fn().mockResolvedValue(null);
const mockVoiceEngineSttQuotaTryConsume = vi
  .fn()
  .mockResolvedValue({ allowed: true, count: 1, limit: 60 });
const mockVoiceEngineTranscribe = vi.fn();
const mockGetHealth = vi.fn().mockResolvedValue({ asr: true, tts: true });
let mockVoiceEngineClient: {
  transcribe: typeof mockVoiceEngineTranscribe;
  getHealth: typeof mockGetHealth;
} | null = null;

const mockWaitForVoiceEngine = vi.fn().mockResolvedValue({ ready: true, elapsedMs: 0 });
vi.mock('../voice/voiceEngineWarmup.js', () => ({
  waitForVoiceEngine: (...args: unknown[]) => mockWaitForVoiceEngine(...args),
}));

vi.mock('../../redis.js', () => ({
  voiceTranscriptCache: {
    get: mockVoiceTranscriptCacheGet,
    store: vi.fn(),
  },
  voiceEngineSttQuota: {
    tryConsume: mockVoiceEngineSttQuotaTryConsume,
  },
}));

vi.mock('../voice/VoiceEngineClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../voice/VoiceEngineClient.js')>();
  return {
    ...actual,
    getVoiceEngineClient: () => mockVoiceEngineClient,
    resetVoiceEngineClient: vi.fn(),
  };
});

const mockElevenLabsSTT = vi.fn();
vi.mock('../voice/ElevenLabsClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../voice/ElevenLabsClient.js')>();
  return {
    ...actual,
    elevenLabsSTT: (...args: unknown[]) => mockElevenLabsSTT(...args),
  };
});

const mockMistralSTT = vi.fn();
vi.mock('../voice/MistralSttClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../voice/MistralSttClient.js')>();
  return {
    ...actual,
    mistralTranscribeAudio: (...args: unknown[]) => mockMistralSTT(...args),
  };
});

const mockTranscodeWebmToOgg = vi.fn();
vi.mock('../voice/audioNormalizer.js', () => ({
  transcodeWebmToOgg: (...args: unknown[]) => mockTranscodeWebmToOgg(...args),
}));

// Mock fetch
global.fetch = vi.fn();

describe('AudioProcessor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVoiceTranscriptCacheGet.mockResolvedValue(null);
    mockVoiceEngineSttQuotaTryConsume.mockResolvedValue({ allowed: true, count: 1, limit: 60 });
    mockVoiceEngineClient = null;
    mockVoiceEngineTranscribe.mockReset();
    mockGetHealth.mockReset().mockResolvedValue({ asr: true, tts: true });
    mockWaitForVoiceEngine.mockReset().mockResolvedValue({ ready: true, elapsedMs: 0 });
    mockElevenLabsSTT.mockReset();
    mockTranscodeWebmToOgg.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('transcribeAudio', () => {
    describe('Redis caching', () => {
      it('should return cached transcript when available', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/attachments/123/456/audio.ogg',
          originalUrl: 'https://cdn.discordapp.com/attachments/123/456/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceTranscriptCacheGet.mockResolvedValue('Cached transcription from Redis');

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(result.text).toBe('Cached transcription from Redis');
        expect(mockVoiceTranscriptCacheGet).toHaveBeenCalledWith(attachment.originalUrl);
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('should skip cache when originalUrl is not provided', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(mockVoiceTranscriptCacheGet).not.toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalled();
      });

      it('logs the fetched audio URL as its shape, never the filename or signed query', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/attachments/111/222/SENTINEL_FILE.ogg?hm=SENTINEL_HM',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(mockLogger.debug).toHaveBeenCalledWith(
          { urlShape: 'cdn.discordapp.com/attachments/111/222' },
          'Fetching audio'
        );
        const logged = JSON.stringify(mockLogger.debug.mock.calls);
        expect(logged).not.toContain('SENTINEL_FILE');
        expect(logged).not.toContain('SENTINEL_HM');
      });

      it('should skip cache when originalUrl is empty string', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          originalUrl: '',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(mockVoiceTranscriptCacheGet).not.toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalled();
      });

      it('should proceed with transcription if cache check fails', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          originalUrl: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceTranscriptCacheGet.mockRejectedValue(new Error('Redis connection failed'));

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'Fallback result' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(result.text).toBe('Fallback result');
        expect(global.fetch).toHaveBeenCalled();
      });

      it('should skip cache when cached value is null', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          originalUrl: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceTranscriptCacheGet.mockResolvedValue(null);

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(global.fetch).toHaveBeenCalled();
      });

      it('should skip cache when cached value is empty string', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          originalUrl: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceTranscriptCacheGet.mockResolvedValue('');

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(global.fetch).toHaveBeenCalled();
      });
    });

    describe('voice-engine integration', () => {
      it('should use voice-engine when configured and healthy', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'Voice engine transcription' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(result.text).toBe('Voice engine transcription');
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });

      it('should return empty string from voice-engine without falling back', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceEngineTranscribe.mockResolvedValue({ text: '' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(result.text).toBe('');
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });

      it('should throw when voice-engine fails and no other provider available', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        mockVoiceEngineTranscribe.mockRejectedValue(new Error('Voice engine down'));
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          'No STT provider available'
        );
      });

      it('should throw when no STT provider is configured', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        // No voice engine, no ElevenLabs key

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          'No STT provider available'
        );
      });

      it('re-throws a TimeoutError instead of laundering it into "No STT provider available"', async () => {
        // The whole point of the un-laundering fix: a voice-engine timeout must
        // propagate as a typed TimeoutError so the job can tag failureReason='timeout'
        // and the bot can say "taking too long" — NOT the generic failure message.
        vi.useFakeTimers();
        try {
          const attachment: AttachmentMetadata = {
            url: 'https://cdn.discordapp.com/audio.ogg',
            name: 'audio.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 1024,
          };

          // TimeoutError is transient → the inner withRetry retries once (3s backoff)
          // then exhausts, wrapping it in a RetryError whose lastError is the TimeoutError.
          mockVoiceEngineTranscribe.mockRejectedValue(
            new TimeoutError(TIMEOUTS.VOICE_ENGINE_API, 'voice engine request')
          );
          mockVoiceEngineClient = {
            transcribe: mockVoiceEngineTranscribe,
            getHealth: mockGetHealth,
          };
          (global.fetch as any).mockResolvedValue({
            ok: true,
            arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
          });

          const promise = transcribeAudio(attachment, { provider: 'voice-engine' });
          const assertion = expect(promise).rejects.toThrow(TimeoutError);
          await vi.runAllTimersAsync();
          await assertion;
        } finally {
          vi.useRealTimers();
        }
      });

      it('throws AudioTooLongError when voice-engine rejects audio as too long (413)', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        // 413 is non-transient → fast-fails (no retry/backoff). Must propagate as a
        // typed AudioTooLongError, not be swallowed to null.
        mockVoiceEngineTranscribe.mockRejectedValue(
          new VoiceEngineError(413, 'Audio too long (800s). Maximum is 720s.')
        );
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          AudioTooLongError
        );
      });

      it('throws UnsupportedAudioFormatError when voice-engine rejects audio as undecodable (415)', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        // 415 is non-transient → fast-fails (no retry/backoff). Must propagate as a
        // typed UnsupportedAudioFormatError, not be swallowed to null.
        mockVoiceEngineTranscribe.mockRejectedValue(
          new VoiceEngineError(415, 'Audio format not recognised')
        );
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          UnsupportedAudioFormatError
        );
      });
    });

    describe('voice-engine warm-up', () => {
      const warmupAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
      };

      beforeEach(() => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });
      });

      it('calls waitForVoiceEngine with asr capability before transcription', async () => {
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'warm result' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        await transcribeAudio(warmupAttachment, { provider: 'voice-engine' });

        expect(mockWaitForVoiceEngine).toHaveBeenCalledWith(mockVoiceEngineClient, 'asr');
        expect(mockWaitForVoiceEngine).toHaveBeenCalledTimes(1);
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });

      it('proceeds with transcription even when warm-up returns false (budget exhausted)', async () => {
        mockWaitForVoiceEngine.mockResolvedValue(false);
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'still works' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        const result = await transcribeAudio(warmupAttachment, { provider: 'voice-engine' });

        expect(result.text).toBe('still works');
        expect(mockWaitForVoiceEngine).toHaveBeenCalledWith(mockVoiceEngineClient, 'asr');
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });

      it('does not call warm-up when voice engine client is null', async () => {
        // No voice engine configured — should throw "No STT provider"
        await expect(
          transcribeAudio(warmupAttachment, { provider: 'voice-engine' })
        ).rejects.toThrow('No STT provider available');
        expect(mockWaitForVoiceEngine).not.toHaveBeenCalled();
      });
    });

    describe('audio fetching', () => {
      it('should fetch audio successfully', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        };

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(2048)),
        });

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(result.text).toBe('transcribed');
        expect(global.fetch).toHaveBeenCalledWith(
          attachment.url,
          expect.objectContaining({
            signal: expect.any(AbortSignal),
          })
        );
      });

      it('should handle fetch failure', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        (global.fetch as any).mockRejectedValue(new Error('Network error'));

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          'Network error'
        );
      });

      it('should handle HTTP error responses', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        (global.fetch as any).mockResolvedValue({
          ok: false,
          statusText: 'Not Found',
        });

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          'Failed to fetch audio: Not Found'
        );
      });

      it('should throw TimeoutError on fetch abort', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        (global.fetch as any).mockRejectedValue(abortError);

        const error = await transcribeAudio(attachment, { provider: 'voice-engine' }).catch(e => e);
        expect(error).toBeInstanceOf(TimeoutError);
        expect(error.operationName).toBe('audio file download');
        expect(error.timeoutMs).toBe(30_000);
      });

      it('should reject non-allowlisted URLs with SSRF guard error before fetching', async () => {
        // Pins the invariant that validateAttachmentUrl runs before any network
        // work inside fetchAudioBuffer. A future refactor that moves the guard
        // to run after fetch (or removes it entirely) would fail this test,
        // even though the happy-path tests above use pre-validated fixtures.
        const attachment: AttachmentMetadata = {
          url: 'https://evil.example.com/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
        };

        await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
          /must be from Discord CDN/
        );
        // Load-bearing: the SSRF guard short-circuits before fetch is invoked.
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('passes redirect: error to fetch in fetchAudioBuffer', async () => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
        });

        const buf = await fetchAudioBuffer('https://cdn.discordapp.com/audio.ogg');

        expect(new Uint8Array(buf)).toEqual(new Uint8Array([1, 2, 3]));
        expect(global.fetch).toHaveBeenCalledWith(
          'https://cdn.discordapp.com/audio.ogg',
          expect.objectContaining({
            signal: expect.any(AbortSignal),
            redirect: 'error',
          })
        );
      });

      it('rejects oversized chunked audio stream with AttachmentTooLargeError without pulling subsequent chunks', async () => {
        const nineMiB = new Uint8Array(9 * 1024 * 1024);
        let pulls = 0;
        let canceled = false;
        let capturedSignal: AbortSignal | undefined;

        const stream = new ReadableStream<Uint8Array>(
          {
            pull(streamController) {
              pulls += 1;
              if (pulls <= 4) {
                streamController.enqueue(nineMiB);
              } else {
                streamController.close();
              }
            },
            cancel() {
              canceled = true;
            },
          },
          { highWaterMark: 0 }
        );

        (global.fetch as any).mockImplementation((_url: string, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve(new Response(stream, { status: 200 }));
        });

        let caught: unknown;
        try {
          await fetchAudioBuffer('https://cdn.discordapp.com/large.ogg');
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AttachmentTooLargeError);
        expect(canceled).toBe(true);
        expect(capturedSignal?.aborted).toBe(true);
        expect(pulls).toBe(3);
      });

      it('translates fetch timeout AbortError to TimeoutError in fetchAudioBuffer', async () => {
        vi.useFakeTimers();
        try {
          (global.fetch as any).mockImplementation(
            (_url: string, init?: RequestInit) =>
              new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  const err = new Error('The operation was aborted');
                  err.name = 'AbortError';
                  reject(err);
                });
              })
          );

          const promise = fetchAudioBuffer('https://cdn.discordapp.com/slow.ogg');
          const assertion = expect(promise).rejects.toThrow(TimeoutError);
          await vi.advanceTimersByTimeAsync(TIMEOUTS.AUDIO_FETCH + 1);
          await assertion;
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe('voice message handling', () => {
      it('should handle voice messages with duration', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/voice.ogg',
          name: 'voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 8192,
          duration: 120,
          isVoiceMessage: true,
        };

        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'Voice message text' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8192)),
        });

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

        expect(result.text).toBe('Voice message text');
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });
    });

    describe('voice-engine retry on transient errors', () => {
      const retryAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
      };

      beforeEach(() => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
      });

      it('should retry on ECONNREFUSED and succeed on second attempt', async () => {
        const econnrefusedCause = new Error('connect ECONNREFUSED') as NodeJS.ErrnoException;
        econnrefusedCause.code = 'ECONNREFUSED';
        const fetchError = new TypeError('fetch failed', { cause: econnrefusedCause });

        mockVoiceEngineTranscribe
          .mockRejectedValueOnce(fetchError)
          .mockResolvedValueOnce({ text: 'Transcribed after retry' });

        const result = await runWithFakeTimers(() =>
          transcribeAudio(retryAttachment, { provider: 'voice-engine' })
        );

        expect(result.text).toBe('Transcribed after retry');
        expect(mockVoiceEngineTranscribe).toHaveBeenCalledTimes(2);
      });

      it('should throw "No STT provider" after all retry attempts fail with transient errors', async () => {
        const fetchError = new TypeError('fetch failed');

        mockVoiceEngineTranscribe.mockRejectedValue(fetchError);

        await expect(
          runWithFakeTimers(() => transcribeAudio(retryAttachment, { provider: 'voice-engine' }))
        ).rejects.toThrow('No STT provider available');
        // 2 attempts (MAX_ATTEMPTS = 2)
        expect(mockVoiceEngineTranscribe).toHaveBeenCalledTimes(2);
      });

      it('should not retry on non-transient errors (fast-fail)', async () => {
        const { VoiceEngineError } = await import('../voice/VoiceEngineClient.js');
        mockVoiceEngineTranscribe.mockRejectedValue(new VoiceEngineError(401, 'Unauthorized'));

        await expect(
          transcribeAudio(retryAttachment, { provider: 'voice-engine' })
        ).rejects.toThrow('No STT provider available');
        // Only 1 attempt — shouldRetry returned false for 401
        expect(mockVoiceEngineTranscribe).toHaveBeenCalledTimes(1);
      });
    });

    describe('voice-engine retry global-timeout short-circuit', () => {
      // Verifies the asymmetric globalTimeoutMs semantics in AudioProcessor.ts:
      // when attempt 1 consumes its full VOICE_ENGINE_API timeout (480s), the
      // global-timeout check at the head of attempt 2 fires (elapsed 483s ≥ 480s)
      // and aborts before voiceEngineClient.transcribe is invoked a second time.
      // Fast-fail attempts (a few seconds) still get retried — covered above.
      //
      // TimeoutError is classified as transient by isTransientVoiceEngineError,
      // so the catch path runs waitBeforeRetry (3s) and reaches attempt-2's head
      // check rather than fast-failing — that's the prerequisite that lets the
      // global-timeout check fire here.

      const retryAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
      };

      beforeEach(() => {
        vi.useFakeTimers();
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1024)),
        });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('should skip attempt 2 when attempt 1 consumes the full per-attempt timeout', async () => {
        // Simulate a full-timeout attempt: advance the fake clock by VOICE_ENGINE_API
        // before throwing. withRetry reads Date.now() (mocked by fake timers) for
        // elapsed-time tracking, so it observes 480s consumed by this attempt.
        mockVoiceEngineTranscribe.mockImplementation(async () => {
          vi.advanceTimersByTime(TIMEOUTS.VOICE_ENGINE_API);
          throw new TimeoutError(TIMEOUTS.VOICE_ENGINE_API, 'Voice Engine STT');
        });

        const promise = transcribeAudio(retryAttachment, { provider: 'voice-engine' });
        // The timeout now propagates as a typed TimeoutError (no longer laundered into
        // "No STT provider available") so the job can tag failureReason='timeout'.
        const assertion = expect(promise).rejects.toThrow(TimeoutError);

        await vi.runAllTimersAsync();
        await assertion;

        // globalTimeoutMs fires at the head of attempt 2 (elapsed 483s ≥ 480s),
        // so transcribe is invoked exactly once. With globalTimeoutMs unset or
        // set above 483s, this would be called twice.
        expect(mockVoiceEngineTranscribe).toHaveBeenCalledTimes(1);
      });
    });

    describe('ElevenLabs STT integration', () => {
      const audioAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 2048,
      };

      beforeEach(() => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(2048)),
        });
      });

      it('should use ElevenLabs STT when apiKey is provided', async () => {
        mockElevenLabsSTT.mockResolvedValue({ text: 'ElevenLabs transcription' });

        const result = await transcribeAudio(audioAttachment, {
          provider: 'elevenlabs',
          apiKey: 'sk_el_test',
        });

        expect(result.text).toBe('ElevenLabs transcription');
        expect(mockElevenLabsSTT).toHaveBeenCalledWith(
          expect.objectContaining({
            apiKey: 'sk_el_test',
            filename: 'audio.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
          })
        );
        // Voice-engine should NOT be called when ElevenLabs succeeds (early return)
        expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
      });

      it('should fall back to voice-engine when ElevenLabs fails', async () => {
        mockElevenLabsSTT.mockRejectedValue(new Error('ElevenLabs down'));
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'Voice engine result' });

        const result = await transcribeAudio(audioAttachment, {
          provider: 'elevenlabs',
          apiKey: 'sk_el_test',
        });

        expect(result.text).toBe('Voice engine result');
        expect(mockElevenLabsSTT).toHaveBeenCalled();
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });

      it('should throw when both ElevenLabs and voice-engine fail', async () => {
        mockElevenLabsSTT.mockRejectedValue(new Error('ElevenLabs down'));
        // No voice engine configured

        await expect(
          transcribeAudio(audioAttachment, { provider: 'elevenlabs', apiKey: 'sk_el_test' })
        ).rejects.toThrow('No STT provider available');
      });

      it('should retry ElevenLabs STT on transient error and succeed', async () => {
        const { ElevenLabsApiError } = await import('../voice/ElevenLabsClient.js');
        mockElevenLabsSTT
          .mockRejectedValueOnce(new ElevenLabsApiError(429, 'Rate limited'))
          .mockResolvedValueOnce({ text: 'Retry succeeded' });

        const result = await runWithFakeTimers(() =>
          transcribeAudio(audioAttachment, {
            provider: 'elevenlabs',
            apiKey: 'sk_el_test',
          })
        );

        expect(result.text).toBe('Retry succeeded');
        expect(mockElevenLabsSTT).toHaveBeenCalledTimes(2);
        expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
      });

      it('should fall back to voice-engine after ElevenLabs retries exhausted', async () => {
        const fetchError = new TypeError('fetch failed');
        mockElevenLabsSTT.mockRejectedValue(fetchError);
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'Fallback result' });

        const result = await runWithFakeTimers(() =>
          transcribeAudio(audioAttachment, {
            provider: 'elevenlabs',
            apiKey: 'sk_el_test',
          })
        );

        expect(result.text).toBe('Fallback result');
        // 2 attempts before fallback
        expect(mockElevenLabsSTT).toHaveBeenCalledTimes(2);
        expect(mockVoiceEngineTranscribe).toHaveBeenCalled();
      });

      it('should not retry ElevenLabs STT on auth errors (fast-fail to fallback)', async () => {
        const { ElevenLabsApiError } = await import('../voice/ElevenLabsClient.js');
        mockElevenLabsSTT.mockRejectedValue(new ElevenLabsApiError(401, 'Unauthorized'));
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'Fallback after auth' });

        const result = await transcribeAudio(audioAttachment, {
          provider: 'elevenlabs',
          apiKey: 'sk_el_test',
        });

        expect(result.text).toBe('Fallback after auth');
        // Only 1 attempt — auth errors fast-fail
        expect(mockElevenLabsSTT).toHaveBeenCalledTimes(1);
      });

      it('should skip ElevenLabs when no apiKey provided', async () => {
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'voice engine result' });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        const result = await transcribeAudio(audioAttachment, { provider: 'voice-engine' });

        expect(mockElevenLabsSTT).not.toHaveBeenCalled();
        expect(result.text).toBe('voice engine result');
      });
    });

    describe('Voice container relabeling (Vencord/Vesktop video/webm)', () => {
      // Declared video/webm (the Vencord/Vesktop mislabel), bytes are actually
      // an EBML container (WebM audio) — the attachment must be relabeled
      // audio/webm AND transcoded to Ogg before reaching any STT provider
      // (voice-engine's in-memory decoder cannot read WebM).
      const webmVoiceAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/voice-message.ogg',
        name: 'voice-message.ogg',
        contentType: 'video/webm',
        isVoiceMessage: true,
        size: 4096,
      };
      const ebmlBytes = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]);
      const transcodedSentinel = Buffer.from('OggS-transcoded-sentinel-bytes');

      beforeEach(() => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(ebmlBytes.buffer),
        });
      });

      it('sends the transcoded Ogg buffer, audio/ogg and a .ogg name to the BYOK provider for a WebM voice message', async () => {
        mockTranscodeWebmToOgg.mockResolvedValue(transcodedSentinel);
        mockMistralSTT.mockResolvedValue({ text: 'transcribed webm voice' });

        const result = await transcribeAudio(webmVoiceAttachment, {
          provider: 'mistral',
          apiKey: 'sk_mi_test',
        });

        expect(result.text).toBe('transcribed webm voice');
        expect(mockTranscodeWebmToOgg).toHaveBeenCalledWith(Buffer.from(ebmlBytes.buffer));
        expect(mockMistralSTT).toHaveBeenCalledWith(
          expect.objectContaining({
            audioBuffer: transcodedSentinel,
            contentType: 'audio/ogg',
            filename: 'voice-message.ogg',
          })
        );
      });

      it('sends the transcoded Ogg buffer, audio/ogg and a .ogg name to voice-engine for a WebM voice message', async () => {
        mockTranscodeWebmToOgg.mockResolvedValue(transcodedSentinel);
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'transcribed via voice-engine' });

        const result = await transcribeAudio(webmVoiceAttachment, { provider: 'voice-engine' });

        expect(result.text).toBe('transcribed via voice-engine');
        expect(mockTranscodeWebmToOgg).toHaveBeenCalledWith(Buffer.from(ebmlBytes.buffer));
        expect(mockVoiceEngineTranscribe).toHaveBeenCalledWith(
          transcodedSentinel,
          'voice-message.ogg',
          'audio/ogg'
        );
      });

      it('falls back to the relabeled WebM when the transcode fails and still transcribes', async () => {
        mockTranscodeWebmToOgg.mockRejectedValue(new Error('ffmpeg exited with code=1'));
        mockMistralSTT.mockResolvedValue({ text: 'transcribed fallback webm' });

        const result = await transcribeAudio(webmVoiceAttachment, {
          provider: 'mistral',
          apiKey: 'sk_mi_test',
        });

        expect(result.text).toBe('transcribed fallback webm');
        expect(mockMistralSTT).toHaveBeenCalledWith(
          expect.objectContaining({
            audioBuffer: Buffer.from(ebmlBytes.buffer),
            contentType: 'audio/webm',
            filename: 'voice-message.webm',
          })
        );
      });

      it('does not transcode an OggS voice attachment declared video/webm', async () => {
        const oggsBytes = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x00, 0x00, 0x00]);
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(oggsBytes.buffer),
        });
        mockMistralSTT.mockResolvedValue({ text: 'transcribed oggs voice' });

        const result = await transcribeAudio(webmVoiceAttachment, {
          provider: 'mistral',
          apiKey: 'sk_mi_test',
        });

        expect(result.text).toBe('transcribed oggs voice');
        expect(mockTranscodeWebmToOgg).not.toHaveBeenCalled();
        expect(mockMistralSTT).toHaveBeenCalledWith(
          expect.objectContaining({ contentType: 'audio/ogg' })
        );
      });

      it('does not transcode a plain audio/ogg voice attachment', async () => {
        const plainAudioAttachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/voice.ogg',
          name: 'voice.ogg',
          contentType: 'audio/ogg',
          isVoiceMessage: true,
          duration: 5,
          size: 4096,
        };
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)),
        });
        mockMistralSTT.mockResolvedValue({ text: 'transcribed plain audio' });

        const result = await transcribeAudio(plainAudioAttachment, {
          provider: 'mistral',
          apiKey: 'sk_mi_test',
        });

        expect(result.text).toBe('transcribed plain audio');
        expect(mockTranscodeWebmToOgg).not.toHaveBeenCalled();
      });
    });

    describe('prefetched bytes (plain WebM upload)', () => {
      it('uses prefetched bytes instead of fetching', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/attachments/1/2/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 8,
        };
        const prefetched = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0]).buffer;
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'prefetched transcript' });

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' }, prefetched);

        expect(result.text).toBe('prefetched transcript');
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('relabels and transcodes a plain (unflagged) video/webm whose prefetched bytes are EBML audio', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/voice-message.ogg',
          name: 'voice-message.ogg',
          contentType: 'video/webm',
          size: 4096,
        };
        const prefetched = hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX);
        const transcodedSentinel = Buffer.from('prefetched-transcoded-sentinel');
        mockTranscodeWebmToOgg.mockResolvedValue(transcodedSentinel);
        mockMistralSTT.mockResolvedValue({ text: 'transcribed prefetched webm' });

        const result = await transcribeAudio(
          attachment,
          { provider: 'mistral', apiKey: 'sk_mi_test' },
          prefetched
        );

        expect(result.text).toBe('transcribed prefetched webm');
        expect(mockTranscodeWebmToOgg).toHaveBeenCalledWith(Buffer.from(prefetched));
        expect(mockMistralSTT).toHaveBeenCalledWith(
          expect.objectContaining({
            audioBuffer: transcodedSentinel,
            contentType: 'audio/ogg',
            filename: 'voice-message.ogg',
          })
        );
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('still serves the cached transcript first when prefetched bytes are supplied', async () => {
        const attachment: AttachmentMetadata = {
          url: 'https://cdn.discordapp.com/attachments/1/2/audio.ogg',
          originalUrl: 'https://cdn.discordapp.com/attachments/1/2/audio.ogg',
          name: 'audio.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 8,
        };
        mockVoiceTranscriptCacheGet.mockResolvedValue('cached transcript text');
        const prefetched = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0]).buffer;

        const result = await transcribeAudio(attachment, { provider: 'voice-engine' }, prefetched);

        expect(result.text).toBe('cached transcript text');
        expect(mockTranscodeWebmToOgg).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
      });
    });

    describe('actualProvider attribution (regression contract)', () => {
      // Pin the contract that `actualProvider` reflects what PRODUCED the
      // text, not what was REQUESTED. Misattribution here is the bug class
      // where users reported "Mistral sounds identical to self-hosted" —
      // every BYOK failure that fell through to voice-engine was being
      // labeled as the requested provider, masking the silent-skip.
      const audioAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 2048,
      };

      beforeEach(() => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(2048)),
        });
      });

      it('returns actualProvider=voice-engine when provider is voice-engine and succeeds', async () => {
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'self-hosted text' });

        const result = await transcribeAudio(audioAttachment, { provider: 'voice-engine' });

        expect(result.actualProvider).toBe('voice-engine');
      });

      it('returns actualProvider=elevenlabs on a successful ElevenLabs request', async () => {
        mockElevenLabsSTT.mockResolvedValue({ text: 'elevenlabs text' });

        const result = await transcribeAudio(audioAttachment, {
          provider: 'elevenlabs',
          apiKey: 'sk_el_test',
        });

        expect(result.actualProvider).toBe('elevenlabs');
      });

      it('returns actualProvider=voice-engine when ElevenLabs was requested but failed (the lying-attribution case)', async () => {
        // Same shape as the Mistral case from the bug report — BYOK
        // provider fails, voice-engine takes over, attribution must
        // reflect what actually produced the text.
        mockElevenLabsSTT.mockRejectedValue(new Error('ElevenLabs 500'));
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'self-hosted fallback' });

        const result = await transcribeAudio(audioAttachment, {
          provider: 'elevenlabs',
          apiKey: 'sk_el_test',
        });

        // Invariant this test pins: voice-engine fallback after BYOK
        // failure must produce actualProvider='voice-engine', not the
        // requested provider. Re-introducing the requested-provider value
        // here is the misattribution class this contract guards against.
        expect(result.text).toBe('self-hosted fallback');
        expect(result.actualProvider).toBe('voice-engine');
      });

      it('returns actualProvider=voice-engine when Mistral was requested but failed (named bug case)', async () => {
        // The exact scenario from the user-reported symptom: Mistral was
        // configured, but the audio output sounded identical to self-hosted
        // because Mistral was failing silently and voice-engine was producing
        // every transcript while still being labeled as Mistral. ElevenLabs
        // covers the same code path above — this test exists to make the
        // named bug case explicit so a future change that breaks ONLY the
        // Mistral path (e.g., a regression in tryBYOKTranscription's mistral
        // branch) fails with an unambiguous message.
        const { MistralSttApiError } = await import('../voice/MistralSttClient.js');
        mockMistralSTT.mockRejectedValue(new MistralSttApiError(500, 'Mistral down'));
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'self-hosted fallback' });

        const result = await runWithFakeTimers(() =>
          transcribeAudio(audioAttachment, {
            provider: 'mistral',
            apiKey: 'sk_mi_test',
          })
        );

        expect(result.text).toBe('self-hosted fallback');
        expect(result.actualProvider).toBe('voice-engine');
      });

      it('returns actualProvider=mistral on a successful Mistral request', async () => {
        mockMistralSTT.mockResolvedValue({ text: 'mistral text' });

        const result = await transcribeAudio(audioAttachment, {
          provider: 'mistral',
          apiKey: 'sk_mi_test',
        });

        expect(result.actualProvider).toBe('mistral');
      });

      it('omits actualProvider on cache hit (cache stores text only — provenance unknown)', async () => {
        const { voiceTranscriptCache } = await import('../../redis.js');
        vi.mocked(voiceTranscriptCache.get).mockResolvedValueOnce('cached text from previous turn');
        const audioAttachmentWithOriginal = {
          ...audioAttachment,
          originalUrl: 'https://cdn.example/voice.ogg',
        };

        const result = await transcribeAudio(audioAttachmentWithOriginal, {
          provider: 'elevenlabs',
          apiKey: 'sk_el_test',
        });

        expect(result.text).toBe('cached text from previous turn');
        // Cache stores text only — provenance not preserved across the
        // cache boundary. Omit attribution rather than re-claim it as the
        // currently-resolved provider; the latter would lie about a cached
        // entry that originally came from a different provider.
        expect(result.actualProvider).toBeUndefined();
      });
    });

    describe('voice-engine STT rate-limit quota', () => {
      const audioAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        originalUrl: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 2048,
      };
      const quotaCtx = { userId: 'user-42', requestId: 'req-quota-1' };

      beforeEach(() => {
        (global.fetch as any).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(2048)),
        });
      });

      it('allows a free user under the limit and forwards userId + requestId to quota', async () => {
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'within cap' });

        const result = await transcribeAudio(
          audioAttachment,
          { provider: 'voice-engine' },
          undefined,
          quotaCtx
        );

        expect(result.text).toBe('within cap');
        expect(mockVoiceEngineSttQuotaTryConsume).toHaveBeenCalledWith('user-42', 'req-quota-1');
      });

      it('throws SttRateLimitError before downloading audio or waking voice-engine when free user is over limit', async () => {
        mockVoiceEngineSttQuotaTryConsume.mockResolvedValueOnce({
          allowed: false,
          count: 60,
          limit: 60,
        });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        await expect(
          transcribeAudio(audioAttachment, { provider: 'voice-engine' }, undefined, quotaCtx)
        ).rejects.toThrow(SttRateLimitError);

        expect(global.fetch).not.toHaveBeenCalled();
        expect(mockWaitForVoiceEngine).not.toHaveBeenCalled();
        expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
      });

      it('exempts BYOK mistral requests from quota even when quota would deny', async () => {
        mockVoiceEngineSttQuotaTryConsume.mockResolvedValue({
          allowed: false,
          count: 60,
          limit: 60,
        });
        mockMistralSTT.mockResolvedValue({ text: 'mistral ok', modelId: 'voxtral-mini-latest' });

        const result = await transcribeAudio(
          audioAttachment,
          { provider: 'mistral', apiKey: 'test-mistral-key' },
          undefined,
          quotaCtx
        );

        expect(result).toEqual({
          text: 'mistral ok',
          actualProvider: 'mistral',
          sttEngine: 'mistral',
          sttVersion: 'voxtral-mini-latest',
        });
        expect(mockVoiceEngineSttQuotaTryConsume).not.toHaveBeenCalled();
      });

      it('exempts BYOK elevenlabs requests from quota even when quota would deny', async () => {
        mockVoiceEngineSttQuotaTryConsume.mockResolvedValue({
          allowed: false,
          count: 60,
          limit: 60,
        });
        mockElevenLabsSTT.mockResolvedValue({ text: 'elevenlabs ok', modelId: 'scribe_v1' });

        const result = await transcribeAudio(
          audioAttachment,
          { provider: 'elevenlabs', apiKey: 'test-elevenlabs-key' },
          undefined,
          quotaCtx
        );

        expect(result).toEqual({
          text: 'elevenlabs ok',
          actualProvider: 'elevenlabs',
          sttEngine: 'elevenlabs',
          sttVersion: 'scribe_v1',
        });
        expect(mockVoiceEngineSttQuotaTryConsume).not.toHaveBeenCalled();
      });

      it('exempts cache hits from quota without calling tryConsume', async () => {
        mockVoiceTranscriptCacheGet.mockResolvedValueOnce('cached voice text');
        mockVoiceEngineSttQuotaTryConsume.mockResolvedValue({
          allowed: false,
          count: 60,
          limit: 60,
        });

        const result = await transcribeAudio(
          audioAttachment,
          { provider: 'voice-engine' },
          undefined,
          quotaCtx
        );

        expect(result.text).toBe('cached voice text');
        expect(mockVoiceEngineSttQuotaTryConsume).not.toHaveBeenCalled();
      });

      it('checks quota before falling back to voice-engine when BYOK fails', async () => {
        mockElevenLabsSTT.mockRejectedValue(new Error('bad key'));
        mockVoiceEngineSttQuotaTryConsume.mockResolvedValueOnce({
          allowed: false,
          count: 60,
          limit: 60,
        });
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };

        await expect(
          transcribeAudio(
            audioAttachment,
            { provider: 'elevenlabs', apiKey: 'test-dummy-key' },
            undefined,
            quotaCtx
          )
        ).rejects.toThrow(SttRateLimitError);

        expect(mockVoiceEngineSttQuotaTryConsume).toHaveBeenCalledWith('user-42', 'req-quota-1');
        expect(mockWaitForVoiceEngine).not.toHaveBeenCalled();
        expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
      });

      it('skips quota for system userId', async () => {
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'system ok' });

        await transcribeAudio(audioAttachment, { provider: 'voice-engine' }, undefined, {
          userId: 'system',
          requestId: 'req-sys',
        });

        expect(mockVoiceEngineSttQuotaTryConsume).not.toHaveBeenCalled();
      });
    });

    describe('bypassCache and STT engine/version metadata', () => {
      const voiceAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/attachments/123/456/voice.ogg',
        originalUrl: 'https://cdn.discordapp.com/attachments/123/456/voice.ogg',
        name: 'voice.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
      };

      beforeEach(() => {
        (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
          ok: true,
          arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(128)),
        });
      });

      it('skips VoiceTranscriptCache lookup when options.bypassCache is true and returns voice-engine engine/version', async () => {
        mockVoiceTranscriptCacheGet.mockResolvedValue('stale cached transcript');
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({
          text: 'fresh parakeet-cpp transcript',
          engine: 'parakeet-cpp',
          version: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
        });

        const result = await transcribeAudio(
          voiceAttachment,
          { provider: 'voice-engine' },
          undefined,
          undefined,
          { bypassCache: true }
        );

        expect(mockVoiceTranscriptCacheGet).not.toHaveBeenCalled();
        expect(result).toEqual({
          text: 'fresh parakeet-cpp transcript',
          actualProvider: 'voice-engine',
          sttEngine: 'parakeet-cpp',
          sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
        });
      });

      it('defaults voice-engine engine/version when legacy voice-engine omits them', async () => {
        mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
        mockVoiceEngineTranscribe.mockResolvedValue({ text: 'legacy engine transcript' });

        const result = await transcribeAudio(voiceAttachment, { provider: 'voice-engine' });

        expect(result).toEqual({
          text: 'legacy engine transcript',
          actualProvider: 'voice-engine',
          sttEngine: 'voice-engine',
          sttVersion: 'unknown',
        });
      });
    });
  });
});
