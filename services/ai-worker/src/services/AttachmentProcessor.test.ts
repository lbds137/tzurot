/**
 * Tests for AttachmentProcessor
 *
 * Tests the parallel attachment processing logic (images, voice messages, files)
 * extracted from ReferencedMessageFormatter.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { AttachmentType } from '@tzurot/common-types/constants/media';
import { RETRY_CONFIG } from '@tzurot/common-types/constants/timing';
import { AudioTooLongError, UnsupportedAudioFormatError } from '@tzurot/common-types/utils/errors';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { processAttachmentsParallel } from './AttachmentProcessor.js';
import { OWN_VOICE_DESCRIPTION } from './voice/ownVoiceGuard.js';
import { buildStoredAttachments, toStoredReference } from './prompt/storedReference.js';
import {
  hexToArrayBuffer,
  CHROMIUM_AUDIO_WEBM_PREFIX_HEX,
  FFMPEG_AV_WEBM_PREFIX_HEX,
} from '../test/mocks/fixtures/webmHeaders.js';

// Use vi.hoisted() to create mocks that persist across test resets
const {
  mockDescribeImage,
  mockTranscribeAudio,
  mockGetSystemSetting,
  mockLogger,
  mockChildLogger,
  mockFetchAudioBuffer,
  mockReadValidCachedDescription,
} = vi.hoisted(() => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    mockDescribeImage: vi.fn(),
    mockTranscribeAudio: vi.fn(),
    // Defaults to the registry default (sticker vision ON) so every pre-existing
    // case behaves exactly as before; only the kill-switch case flips it.
    mockGetSystemSetting: vi.fn(() => true),
    mockChildLogger: child,
    mockLogger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    },
    mockFetchAudioBuffer: vi.fn(),
    mockReadValidCachedDescription: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@tzurot/common-types/services/SystemSettingsService', () => ({
  getSystemSetting: mockGetSystemSetting,
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

// Mock the MultimodalProcessor module
vi.mock('./MultimodalProcessor.js', () => ({
  describeImage: mockDescribeImage,
  transcribeAudio: mockTranscribeAudio,
}));

// AttachmentProcessor now imports the real plainWebmAudioSniff module (not
// mocked) so a plain video/webm's routing decision is exercised for real;
// only its own fetch dependency is mocked, matching plainWebmAudioSniff's own
// test.
vi.mock('./multimodal/AudioProcessor.js', () => ({
  fetchAudioBuffer: (...args: unknown[]) => mockFetchAudioBuffer(...args),
}));

vi.mock('./multimodal/visionDescriptionValidity.js', () => ({
  readValidCachedDescription: (...args: unknown[]) => mockReadValidCachedDescription(...args),
}));

describe('AttachmentProcessor', () => {
  /** The renderable half of each built pair — what these cases assert on. */
  const rendered = (built: { attachment: unknown }[]): unknown[] =>
    built.map(entry => entry.attachment);

  let mockPersonality: LoadedPersonality;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks preserves a configured mockResolvedValue/mockRejectedValue
    // (it only clears call history), so an explicit reset here keeps one
    // test's fetch outcome from leaking into the next — the same leak
    // `mockGetSystemSetting.mockReturnValueOnce` above guards against.
    mockFetchAudioBuffer.mockReset();
    mockReadValidCachedDescription.mockReset();
    mockReadValidCachedDescription.mockResolvedValue(null);
    vi.useFakeTimers();

    mockPersonality = {
      id: 'test-personality',
      name: 'TestBot',
      displayName: 'Test Bot',
      slug: 'testbot',
      ownerId: 'owner-uuid-test',
      systemPrompt: 'Test system prompt',
      model: 'test-model',
      provider: 'openrouter',
      temperature: 0.7,
      maxTokens: 2000,
      contextWindowTokens: 131072,
      characterInfo: 'Test character',
      personalityTraits: 'Test traits',
      voiceEnabled: false,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('processAttachmentsParallel', () => {
    it('does not spend a vision call on a sticker when the kill switch is off', async () => {
      // The reference/quoted/forwarded path reaches vision through here, NOT
      // through DownloadAttachmentsStep — so the switch has to bite here too.
      // Without this, turning sticker vision OFF still bills for every sticker
      // in a reply's quoted message: a switch that reads as off while spending.
      // `Once`, not a persistent return: `vi.clearAllMocks()` in beforeEach
      // clears call history but NOT a configured mockReturnValue, so the plain
      // form leaks "switch off" into every later test in the file. Harmless
      // today (nothing below uses a sticker) and a trap tomorrow — the next
      // sticker test added anywhere after this would silently inherit it and
      // fail for a reason unrelated to its own change.
      // One call per processAttachmentsParallel, so Once is exactly the scope.
      mockGetSystemSetting.mockReturnValueOnce(false);

      const result = await processAttachmentsParallel({
        attachments: [
          { url: 'https://cdn/sticker.png', contentType: 'image/png', isSticker: true },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      } as never);

      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });

    it('still describes a NON-sticker image when the sticker switch is off', async () => {
      // The switch governs stickers only; an ordinary quoted image is untouched.
      // `Once`, not a persistent return: `vi.clearAllMocks()` in beforeEach
      // clears call history but NOT a configured mockReturnValue, so the plain
      // form leaks "switch off" into every later test in the file. Harmless
      // today (nothing below uses a sticker) and a trap tomorrow — the next
      // sticker test added anywhere after this would silently inherit it and
      // fail for a reason unrelated to its own change.
      // One call per processAttachmentsParallel, so Once is exactly the scope.
      mockGetSystemSetting.mockReturnValueOnce(false);
      mockDescribeImage.mockResolvedValue('a photo of a dog');

      await processAttachmentsParallel({
        attachments: [{ url: 'https://cdn/photo.png', contentType: 'image/png' }],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      } as never);

      expect(mockDescribeImage).toHaveBeenCalled();
    });

    it('CANARY: a later test still sees sticker vision ON (leak check)', async () => {
      // Placed AFTER the two kill-switch cases in file order. If either leaked
      // its `false` return, this sticker would be filtered and describeImage
      // would never fire.
      mockDescribeImage.mockResolvedValue('a sticker of a cat');
      await processAttachmentsParallel({
        attachments: [{ url: 'https://cdn/s.png', contentType: 'image/png', isSticker: true }],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      } as never);
      expect(mockDescribeImage).toHaveBeenCalled();
    });

    it('should return empty array for empty attachments', async () => {
      const result = await processAttachmentsParallel({
        attachments: [],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toEqual([]);
    });

    it('should return empty array for undefined attachments', async () => {
      const result = await processAttachmentsParallel({
        attachments: undefined,
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toEqual([]);
    });

    it('should process image attachments', async () => {
      mockDescribeImage.mockResolvedValue('A beautiful landscape');

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 1000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'image',
        filename: 'photo.png',
        contentType: 'image/png',
        description: 'A beautiful landscape',
      });
      expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    });

    it('forwards the resolved vision provider and model to describeImage (cross-provider key)', async () => {
      mockDescribeImage.mockResolvedValue('A cross-provider description');

      await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 1000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        userApiKey: 'vision-provider-key',
        visionProvider: AIProvider.OpenRouter,
        model: 'google/gemma-4-31b-it',
      });

      // The resolved vision key/provider/model must reach describeImage so the
      // reference path doesn't 401 on a cross-provider vision model.
      expect(mockDescribeImage).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/image.png' }),
        mockPersonality,
        false,
        'vision-provider-key',
        expect.objectContaining({
          provider: AIProvider.OpenRouter,
          model: 'google/gemma-4-31b-it',
        })
      );
    });

    it('should process voice message attachments', async () => {
      mockTranscribeAudio.mockResolvedValue({
        text: 'Hello world',
        actualProvider: 'voice-engine',
      });

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 10,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'voice.ogg',
        contentType: 'audio/ogg',
        durationSeconds: 10,
        description: 'Hello world',
      });
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
    });

    describe("the persona's own voice reference (authorRole)", () => {
      const ownVoiceAttachment = {
        url: 'https://example.com/own-voice.ogg',
        contentType: 'audio/ogg',
        name: 'own-voice.ogg',
        size: 5000,
        isVoiceMessage: true,
        duration: 8,
      };

      it('never calls transcribeAudio for authorRole="assistant" and renders the static description', async () => {
        const result = await processAttachmentsParallel({
          attachments: [ownVoiceAttachment],
          referenceNumber: 1,
          personality: mockPersonality,
          isGuestMode: false,
          authorRole: 'assistant',
        });

        expect(mockTranscribeAudio).not.toHaveBeenCalled();
        expect(result).toHaveLength(1);
        expect(result[0].attachment).toEqual({
          kind: 'voice',
          filename: 'own-voice.ogg',
          contentType: 'audio/ogg',
          durationSeconds: 8,
          description: OWN_VOICE_DESCRIPTION,
        });
      });

      it('ignores a preprocessed transcript too — a cache hit predating this guard is still our own TTS', async () => {
        const result = await processAttachmentsParallel({
          attachments: [ownVoiceAttachment],
          referenceNumber: 1,
          personality: mockPersonality,
          isGuestMode: false,
          authorRole: 'assistant',
          preprocessedAttachments: [
            {
              type: AttachmentType.Audio,
              description: 'a stale cached transcript of our own TTS',
              originalUrl: ownVoiceAttachment.url,
              metadata: ownVoiceAttachment,
            },
          ],
        });

        expect(mockTranscribeAudio).not.toHaveBeenCalled();
        expect(result[0].attachment).toMatchObject({ description: OWN_VOICE_DESCRIPTION });
      });

      it('still transcribes normally for authorRole="user" (unchanged)', async () => {
        mockTranscribeAudio.mockResolvedValue({
          text: 'a human said this',
          actualProvider: 'voice-engine',
        });

        const result = await processAttachmentsParallel({
          attachments: [ownVoiceAttachment],
          referenceNumber: 1,
          personality: mockPersonality,
          isGuestMode: false,
          authorRole: 'user',
        });

        expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
        expect(result[0].attachment).toMatchObject({ description: 'a human said this' });
        // A genuine voice message is the participant's own speech: unmarked.
        expect(result[0].attachment).not.toHaveProperty('source', 'shared-file');
      });

      it('still transcribes normally when authorRole is absent (legacy references, unchanged)', async () => {
        mockTranscribeAudio.mockResolvedValue({
          text: 'legacy reference audio',
          actualProvider: 'voice-engine',
        });

        const result = await processAttachmentsParallel({
          attachments: [ownVoiceAttachment],
          referenceNumber: 1,
          personality: mockPersonality,
          isGuestMode: false,
        });

        expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
        expect(result[0].attachment).toMatchObject({ description: 'legacy reference audio' });
      });
    });

    it('should handle regular file attachments', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/doc.pdf',
            contentType: 'application/pdf',
            name: 'document.pdf',
            size: 50000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'document.pdf',
        contentType: 'application/pdf',
      });
      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('should process multiple attachments in parallel', async () => {
      // Prove concurrency directly instead of via wall-clock timing: track how many
      // processing callbacks are in-flight simultaneously. Promise.allSettled dispatch
      // means both the image and voice mocks enter before either resolves, so the peak
      // overlap is > 1. Sequential processing would never exceed 1. This is deterministic
      // (no real delays), so it can't flake under load.
      let inFlight = 0;
      let maxInFlight = 0;
      const trackOverlap = async <T>(value: T): Promise<T> => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve(); // suspend so concurrently-dispatched callbacks overlap
        inFlight--;
        return value;
      };
      mockDescribeImage.mockImplementation(() => trackOverlap('Image description'));
      mockTranscribeAudio.mockImplementation(() => trackOverlap('Voice transcription'));

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 1000,
          },
          {
            url: 'https://example.com/voice.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 5,
          },
          {
            url: 'https://example.com/doc.pdf',
            contentType: 'application/pdf',
            name: 'doc.pdf',
            size: 50000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toHaveLength(3);
      expect(result[0].attachment).toMatchObject({ kind: 'image', filename: 'photo.png' });
      expect(result[1].attachment).toMatchObject({
        kind: 'voice',
        filename: 'voice.ogg',
        durationSeconds: 5,
      });
      expect(result[2].attachment).toEqual({
        kind: 'file',
        filename: 'doc.pdf',
        contentType: 'application/pdf',
      });

      // Image + voice callbacks were in-flight at the same time → concurrent dispatch.
      expect(maxInFlight).toBeGreaterThan(1);
    });

    it('should handle image processing failures gracefully', async () => {
      mockDescribeImage.mockRejectedValue(new Error('Vision API failed'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/broken.png',
            contentType: 'image/png',
            name: 'broken.png',
            size: 1000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result).toHaveLength(1);
      // Still rendered, and it says WHY there is no description — an attachment
      // that silently vanishes on failure is the drop class `status` closes.
      expect(result[0].attachment).toEqual({
        kind: 'image',
        filename: 'broken.png',
        contentType: 'image/png',
        status: 'undescribed',
      });
    });

    it('should handle voice transcription failures gracefully', async () => {
      mockTranscribeAudio.mockRejectedValue(new Error('STT failed'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 5,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'voice.ogg',
        contentType: 'audio/ogg',
        durationSeconds: 5,
        status: 'untranscribed',
      });
    });

    it('fast-fails a deterministic AudioTooLongError instead of retrying', async () => {
      mockTranscribeAudio.mockRejectedValue(new AudioTooLongError('too long'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice-too-long.ogg',
            contentType: 'audio/ogg',
            name: 'voice-too-long.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 600,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'voice-too-long.ogg',
        contentType: 'audio/ogg',
        durationSeconds: 600,
        status: 'untranscribed',
      });
    });

    it('fast-fails a deterministic UnsupportedAudioFormatError instead of retrying', async () => {
      mockTranscribeAudio.mockRejectedValue(new UnsupportedAudioFormatError('bad format'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice-bad-format.ogg',
            contentType: 'audio/ogg',
            name: 'voice-bad-format.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 5,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'voice-bad-format.ogg',
        contentType: 'audio/ogg',
        durationSeconds: 5,
        status: 'untranscribed',
      });
    });

    it('control: still retries a plain transient transcription error MAX_ATTEMPTS times', async () => {
      mockTranscribeAudio.mockRejectedValue(new Error('STT connection reset'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice-transient.ogg',
            contentType: 'audio/ogg',
            name: 'voice-transient.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 5,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(RETRY_CONFIG.MAX_ATTEMPTS);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'voice-transient.ogg',
        contentType: 'audio/ogg',
        durationSeconds: 5,
        status: 'untranscribed',
      });
    });

    it('should use preprocessed image descriptions when available', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 1000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'Preprocessed landscape',
            originalUrl: 'https://example.com/image.png',
            metadata: {
              url: 'https://example.com/image.png',
              name: 'photo.png',
              contentType: 'image/png',
              size: 1000,
            },
          },
        ],
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toMatchObject({
        kind: 'image',
        filename: 'photo.png',
        description: 'Preprocessed landscape',
      });
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('should use preprocessed voice transcriptions when available', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 10,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Audio,
            description: 'Preprocessed transcription',
            originalUrl: 'https://example.com/voice.ogg',
            metadata: {
              url: 'https://example.com/voice.ogg',
              name: 'voice.ogg',
              contentType: 'audio/ogg',
              size: 5000,
              isVoiceMessage: true,
              duration: 10,
            },
          },
        ],
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toMatchObject({
        kind: 'voice',
        filename: 'voice.ogg',
        durationSeconds: 10,
        description: 'Preprocessed transcription',
      });
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('should fall back to inline processing when preprocessed URL does not match', async () => {
      mockDescribeImage.mockResolvedValue('Inline fallback');

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/actual.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 1000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'Wrong image',
            originalUrl: 'https://example.com/different.png',
            metadata: {
              url: 'https://example.com/different.png',
              name: 'other.png',
              contentType: 'image/png',
              size: 2000,
            },
          },
        ],
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toMatchObject({
        kind: 'image',
        filename: 'photo.png',
        description: 'Inline fallback',
      });
      expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    });

    it('keeps modality and identity when processing throws before dispatch', async () => {
      // The last-resort path: something threw OUTSIDE the per-attachment
      // try/catch, so the processor never got to classify its own failure.
      // Forced here by making the preprocessed lookup throw — the one piece of
      // work that runs before dispatch.
      //
      // What must survive is the SHAPE. An image that blew up must not read as
      // an ordinary document, and it must not vanish: the predecessor rendered
      // a nameless `<file/>` for every rejection, which is indistinguishable
      // from a real unprocessed file and loses the fact that anything failed.
      // Must be NON-empty: findPreprocessedByUrl early-returns on a zero-length
      // list, so an empty array never reaches `.find` and the throw never fires.
      const exploding = [
        {
          type: AttachmentType.Image,
          description: 'unused',
          originalUrl: 'https://example.com/other.png',
          metadata: {
            url: 'https://example.com/other.png',
            name: 'other.png',
            contentType: 'image/png',
            size: 1,
          },
        },
      ];
      exploding.find = () => {
        throw new Error('boom before dispatch');
      };

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/photo.png',
            contentType: 'image/png',
            name: 'photo.png',
            size: 1000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: exploding,
      });

      expect(rendered(result)).toEqual([
        {
          kind: 'image',
          filename: 'photo.png',
          contentType: 'image/png',
          status: 'unprocessed',
        },
      ]);
    });

    it('preserves each modality across the pre-dispatch failure', async () => {
      // The voice and file arms of the same fallback. Covered explicitly rather
      // than left to "it mirrors the image arm": the whole point of the arm is
      // that a failed voice message does not read as a document, so an untested
      // arm is exactly where that would regress unnoticed.
      const exploding = [
        {
          type: AttachmentType.Image,
          description: 'unused',
          originalUrl: 'https://example.com/other.png',
          metadata: {
            url: 'https://example.com/other.png',
            name: 'other.png',
            contentType: 'image/png',
            size: 1,
          },
        },
      ];
      exploding.find = () => {
        throw new Error('boom before dispatch');
      };

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/note.ogg',
            contentType: 'audio/ogg',
            name: 'note.ogg',
            size: 100,
            isVoiceMessage: true,
            duration: 4,
          },
          {
            url: 'https://example.com/doc.pdf',
            contentType: 'application/pdf',
            name: 'doc.pdf',
            size: 200,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: exploding,
      });

      expect(rendered(result)).toEqual([
        {
          kind: 'voice',
          filename: 'note.ogg',
          contentType: 'audio/ogg',
          // Duration comes from Discord's metadata, not from the transcription
          // that failed — so it survives the failure.
          durationSeconds: 4,
          status: 'unprocessed',
        },
        {
          kind: 'file',
          filename: 'doc.pdf',
          contentType: 'application/pdf',
          status: 'unprocessed',
        },
      ]);
    });

    it('pairs each built element with its source URL', async () => {
      // Not rendered — it is the key the enrichment gets written down under, so
      // a description the model saw this turn can be replayed the next one.
      const result = await processAttachmentsParallel({
        attachments: [
          { url: 'https://example.com/a.png', contentType: 'image/png', name: 'a.png', size: 1 },
          {
            url: 'https://example.com/b.pdf',
            contentType: 'application/pdf',
            name: 'b.pdf',
            size: 2,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result.map(entry => entry.url)).toEqual([
        'https://example.com/a.png',
        'https://example.com/b.pdf',
      ]);
    });

    it('should treat non-voice audio files as regular files', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/music.mp3',
            contentType: 'audio/mp3',
            name: 'music.mp3',
            size: 5000000,
            isVoiceMessage: false,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'music.mp3',
        contentType: 'audio/mp3',
      });
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });
  });

  describe('vision concurrency bound', () => {
    it('keeps at most 4 vision walks in flight for a 10-image message and returns every result in input order', async () => {
      // Each describeImage call parks until released, so the in-flight count is observable.
      // With the bound at 4 the first wave is exactly 4 calls; the rest wait for a slot.
      const release: Array<() => void> = [];
      let inFlight = 0;
      let maxInFlight = 0;
      mockDescribeImage.mockImplementation(
        () =>
          new Promise<string>(resolve => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            release.push(() => {
              inFlight--;
              resolve('image description');
            });
          })
      );

      const attachments = Array.from({ length: 10 }, (_, i) => ({
        url: `https://example.com/img${i}.png`,
        contentType: 'image/png',
        name: `img${i}.png`,
        size: 1000,
      }));
      const pending = processAttachmentsParallel({
        attachments,
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      expect(release).toHaveLength(4);

      let released = 0;
      while (release.length > 0) {
        release.shift()?.();
        released++;
        for (let i = 0; i < 20; i++) {
          await Promise.resolve();
        }
      }

      const result = await pending;
      expect(released).toBe(10);
      expect(maxInFlight).toBe(4);
      expect(mockDescribeImage).toHaveBeenCalledTimes(10);
      expect(result.map(entry => entry.attachment)).toHaveLength(10);
      expect(result.map(entry => (entry.attachment as { filename?: string }).filename)).toEqual(
        attachments.map(attachment => attachment.name)
      );
    });
  });

  describe('image provenance (source) survives every arm', () => {
    // `source` rides on the shared `identity` object in `processImageAttachment`
    // and `unprocessedAttachment`, so all three arms (preprocessed hit, a fresh
    // describe call failing, and the outer pre-dispatch catch) must carry it —
    // it is identity, not enrichment, and must not depend on the description
    // succeeding.
    it('carries source="link-preview" through the preprocessed-hit arm', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/embed.png',
            contentType: 'image/png',
            name: 'embed.png',
            size: 1000,
            isEmbedPreview: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'Preprocessed embed description',
            originalUrl: 'https://example.com/embed.png',
            metadata: {
              url: 'https://example.com/embed.png',
              name: 'embed.png',
              contentType: 'image/png',
              size: 1000,
              isEmbedPreview: true,
            },
          },
        ],
      });

      expect(result[0].attachment).toEqual({
        kind: 'image',
        filename: 'embed.png',
        contentType: 'image/png',
        source: 'link-preview',
        description: 'Preprocessed embed description',
      });
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('carries source="link-preview" through the vision-failure arm', async () => {
      mockDescribeImage.mockRejectedValue(new Error('Vision API failed'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/embed-broken.png',
            contentType: 'image/png',
            name: 'embed-broken.png',
            size: 1000,
            isEmbedPreview: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      // Provenance is identity, not enrichment — it must survive the
      // description failing, not just accompany a successful one.
      expect(result[0].attachment).toEqual({
        kind: 'image',
        filename: 'embed-broken.png',
        contentType: 'image/png',
        source: 'link-preview',
        status: 'undescribed',
      });
    });

    it('carries source="link-preview" through the pre-dispatch (unprocessed) arm', async () => {
      // Same forced pre-dispatch throw as the modality-preservation cases
      // above: the lookup blows up before classification, so the outer catch's
      // `unprocessedAttachment` builds the element instead of
      // `processImageAttachment`.
      const exploding = [
        {
          type: AttachmentType.Image,
          description: 'unused',
          originalUrl: 'https://example.com/other.png',
          metadata: {
            url: 'https://example.com/other.png',
            name: 'other.png',
            contentType: 'image/png',
            size: 1,
          },
        },
      ];
      exploding.find = () => {
        throw new Error('boom before dispatch');
      };

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/embed-unprocessed.png',
            contentType: 'image/png',
            name: 'embed-unprocessed.png',
            size: 1000,
            isEmbedPreview: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: exploding,
      });

      expect(result[0].attachment).toEqual({
        kind: 'image',
        filename: 'embed-unprocessed.png',
        contentType: 'image/png',
        source: 'link-preview',
        status: 'unprocessed',
      });
    });

    it('carries spoiler: true through the preprocessed-hit arm', async () => {
      // Twin of the link-preview preprocessed-hit case above: the spoiler flag
      // is identity, not enrichment, and rides the same shared `identity`
      // object `processImageAttachment` builds.
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/SPOILER_cat.png',
            contentType: 'image/png',
            name: 'SPOILER_cat.png',
            size: 1000,
            isSpoiler: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'a cat',
            originalUrl: 'https://example.com/SPOILER_cat.png',
            metadata: {
              url: 'https://example.com/SPOILER_cat.png',
              name: 'SPOILER_cat.png',
              contentType: 'image/png',
              size: 1000,
              isSpoiler: true,
            },
          },
        ],
      });

      expect(result[0].attachment).toEqual({
        kind: 'image',
        filename: 'SPOILER_cat.png',
        contentType: 'image/png',
        spoiler: true,
        description: 'a cat',
      });
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });
  });

  describe('spoiler propagation to voice and file arms', () => {
    it('carries spoiler: true through a transcribed voice message', async () => {
      mockTranscribeAudio.mockResolvedValue({
        text: 'a secret message',
        actualProvider: 'voice-engine',
      });

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/SPOILER_voice.ogg',
            contentType: 'audio/ogg',
            name: 'SPOILER_voice.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 5,
            isSpoiler: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'SPOILER_voice.ogg',
        contentType: 'audio/ogg',
        durationSeconds: 5,
        spoiler: true,
        description: 'a secret message',
      });
    });

    it('carries spoiler: true through a regular file attachment', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/SPOILER_doc.pdf',
            contentType: 'application/pdf',
            name: 'SPOILER_doc.pdf',
            size: 50000,
            isSpoiler: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'SPOILER_doc.pdf',
        contentType: 'application/pdf',
        spoiler: true,
      });
    });

    it('carries spoiler: true through the pre-dispatch (unprocessed) arm for voice and file', async () => {
      // Same forced pre-dispatch throw as the modality-preservation cases
      // above: the lookup blows up before classification, so the outer
      // catch's `unprocessedAttachment` builds the element instead of the
      // per-modality helpers.
      const exploding = [
        {
          type: AttachmentType.Image,
          description: 'unused',
          originalUrl: 'https://example.com/other.png',
          metadata: {
            url: 'https://example.com/other.png',
            name: 'other.png',
            contentType: 'image/png',
            size: 1,
          },
        },
      ];
      exploding.find = () => {
        throw new Error('boom before dispatch');
      };

      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/SPOILER_note.ogg',
            contentType: 'audio/ogg',
            name: 'SPOILER_note.ogg',
            size: 100,
            isVoiceMessage: true,
            duration: 4,
            isSpoiler: true,
          },
          {
            url: 'https://example.com/SPOILER_doc.pdf',
            contentType: 'application/pdf',
            name: 'SPOILER_doc.pdf',
            size: 200,
            isSpoiler: true,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: exploding,
      });

      expect(rendered(result)).toEqual([
        {
          kind: 'voice',
          filename: 'SPOILER_note.ogg',
          contentType: 'audio/ogg',
          durationSeconds: 4,
          spoiler: true,
          status: 'unprocessed',
        },
        {
          kind: 'file',
          filename: 'SPOILER_doc.pdf',
          contentType: 'application/pdf',
          spoiler: true,
          status: 'unprocessed',
        },
      ]);
    });
  });

  describe('requestId correlation', () => {
    // The reason this module logs at all is to explain a reference whose
    // enrichment went missing, and a failure line nobody can tie back to the
    // request that produced it is close to unusable. The binding is pure
    // correlation — nothing below asserts on rendered output, because none of it
    // changes.
    const imageOptions = (
      requestId?: string
    ): Parameters<typeof processAttachmentsParallel>[0] => ({
      attachments: [
        {
          url: 'https://example.com/broken.png',
          contentType: 'image/png',
          name: 'broken.png',
          size: 1000,
        },
      ],
      referenceNumber: 1,
      personality: mockPersonality,
      isGuestMode: false,
      requestId,
    });

    it('emits the image failure through a logger bound to the requestId', async () => {
      mockDescribeImage.mockRejectedValue(new Error('Vision API failed'));

      const promise = processAttachmentsParallel(imageOptions('req-image'));
      await vi.runAllTimersAsync();
      await promise;

      expect(mockLogger.child).toHaveBeenCalledWith({ requestId: 'req-image' });
      expect(mockChildLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ referenceNumber: 1, urlShape: 'example.com' }),
        'Image processing failed'
      );
      // The unbound module logger must not carry the line — an uncorrelated copy
      // is the state this change exists to remove.
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('logs a Discord CDN attachment URL as its shape: no filename, no signed query', async () => {
      mockDescribeImage.mockRejectedValue(new Error('Vision API failed'));
      const options = imageOptions('req-leak');

      const promise = processAttachmentsParallel({
        ...options,
        attachments: [
          {
            url: 'https://cdn.discordapp.com/attachments/111/222/secret%20diary.png?ex=1&hm=abc',
            contentType: 'image/png',
            name: 'secret diary.png',
            size: 1000,
          },
        ],
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(mockChildLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ urlShape: 'cdn.discordapp.com/attachments/111/222' }),
        'Image processing failed'
      );
      const allLogged = JSON.stringify([
        ...mockChildLogger.error.mock.calls,
        ...mockChildLogger.info.mock.calls,
        ...mockChildLogger.debug.mock.calls,
      ]);
      expect(allLogged).not.toContain('secret');
      expect(allLogged).not.toContain('hm=abc');
    });

    it('emits the voice failure through the bound logger', async () => {
      mockTranscribeAudio.mockRejectedValue(new Error('STT failed'));

      const promise = processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/voice.ogg',
            contentType: 'audio/ogg',
            name: 'voice.ogg',
            size: 5000,
            isVoiceMessage: true,
            duration: 5,
          },
        ],
        referenceNumber: 2,
        personality: mockPersonality,
        isGuestMode: false,
        requestId: 'req-voice',
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(mockLogger.child).toHaveBeenCalledWith({ requestId: 'req-voice' });
      expect(mockChildLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ referenceNumber: 2, urlShape: 'example.com' }),
        'Voice transcription failed'
      );
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('correlates the fan-out catch, not only the per-modality failures', async () => {
      // The pre-dispatch throw (same forced shape as the modality-preservation
      // cases above) is the one failure site OUTSIDE the two helpers, so it is
      // the one that would silently keep the unbound logger.
      const exploding = [
        {
          type: AttachmentType.Image,
          description: 'unused',
          originalUrl: 'https://example.com/other.png',
          metadata: {
            url: 'https://example.com/other.png',
            name: 'other.png',
            contentType: 'image/png',
            size: 1,
          },
        },
      ];
      exploding.find = () => {
        throw new Error('boom before dispatch');
      };

      await processAttachmentsParallel({
        ...imageOptions('req-fanout'),
        preprocessedAttachments: exploding,
      });

      expect(mockLogger.child).toHaveBeenCalledWith({ requestId: 'req-fanout' });
      expect(mockChildLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ referenceNumber: 1, urlShape: 'example.com' }),
        'Unexpected error in attachment processing'
      );
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('threads the bound logger into withRetry so retry warnings correlate too', async () => {
      // withRetry raises its own warnings between attempts. Those are the lines
      // that say a paid call was retried, so leaving them on the module logger
      // would strand exactly the spend evidence next to a correlated failure.
      mockDescribeImage.mockRejectedValue(new Error('Vision API failed'));

      const promise = processAttachmentsParallel(imageOptions('req-retry'));
      await vi.runAllTimersAsync();
      await promise;

      expect(mockChildLogger.warn).toHaveBeenCalled();
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('uses the module logger when no requestId is threaded', async () => {
      // Legacy callers thread nothing; they must not pay for a child binding and
      // must keep logging exactly as before.
      mockDescribeImage.mockRejectedValue(new Error('Vision API failed'));

      const promise = processAttachmentsParallel(imageOptions());
      await vi.runAllTimersAsync();
      await promise;

      expect(mockLogger.child).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ referenceNumber: 1, urlShape: 'example.com' }),
        'Image processing failed'
      );
      expect(mockChildLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('plain video/webm reference attachments', () => {
    // A voice recording re-uploaded as a plain file arrives `video/webm` with
    // no voice flag, so `classifyAttachment` routes it through the `file`
    // case — which now sniffs its bytes before falling back to a stub.
    const plainWebm = {
      url: 'https://example.com/plain.webm',
      contentType: 'video/webm',
      name: 'plain.webm',
      size: 4096,
    };

    it('SEAM: routes an audio-only plain webm to STT and renders it as voice', async () => {
      const buffer = hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX);
      mockFetchAudioBuffer.mockResolvedValue(buffer);
      mockTranscribeAudio.mockResolvedValue({
        text: 'hello there',
        actualProvider: 'voice-engine',
      });

      const result = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result).toHaveLength(1);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        durationSeconds: undefined,
        source: 'shared-file',
        description: 'hello there',
      });
      expect(mockFetchAudioBuffer).toHaveBeenCalledTimes(1);
      expect(mockFetchAudioBuffer).toHaveBeenCalledWith(plainWebm.url);
      // The sniff's own fetch is the ONLY fetch — transcribeAudio must reuse
      // those bytes rather than downloading the attachment a second time.
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(mockTranscribeAudio.mock.calls[0][2]).toBe(buffer);
      expect(mockLogger.info).toHaveBeenCalledWith(
        { referenceNumber: 1, byteLength: buffer.byteLength },
        'Plain WebM upload is audio-only; routing to STT'
      );
    });

    it('CHAIN: the live transcript survives persist and replay (processAttachmentsParallel → toStoredReference → buildStoredAttachments)', async () => {
      mockFetchAudioBuffer.mockResolvedValue(hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX));
      mockTranscribeAudio.mockResolvedValue({
        text: 'hello there',
        actualProvider: 'voice-engine',
      });

      const built = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      const stored = toStoredReference(
        {
          referenceNumber: 1,
          discordMessageId: 'msg-1',
          discordUserId: 'discord-user-1',
          authorUsername: 'alice',
          authorDisplayName: 'Alice',
          authorRole: 'user',
          content: '',
          embeds: '',
          timestamp: '2026-07-31T12:00:00.000Z',
          locationContext: '<location channel="general"/>',
          attachments: [plainWebm],
        },
        built
      );

      expect(buildStoredAttachments(stored)).toEqual([
        {
          kind: 'voice',
          filename: 'plain.webm',
          contentType: 'video/webm',
          durationSeconds: undefined,
          source: 'shared-file',
          description: 'hello there',
        },
      ]);
    });

    it('renders an A/V plain webm (has a video track) as a file stub, without calling STT', async () => {
      mockFetchAudioBuffer.mockResolvedValue(hexToArrayBuffer(FFMPEG_AV_WEBM_PREFIX_HEX));

      const result = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'plain.webm',
        contentType: 'video/webm',
      });
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('falls back to a file stub when the sniff fetch rejects', async () => {
      mockFetchAudioBuffer.mockRejectedValue(new Error('network down'));

      const result = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'plain.webm',
        contentType: 'video/webm',
      });
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('never sniffs a non-webm file', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/doc.pdf',
            contentType: 'application/pdf',
            name: 'document.pdf',
            size: 50000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });

      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'document.pdf',
        contentType: 'application/pdf',
      });
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
    });

    it('renders untranscribed when STT fails on an audio-only plain webm', async () => {
      mockFetchAudioBuffer.mockResolvedValue(hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX));
      mockTranscribeAudio.mockRejectedValue(new UnsupportedAudioFormatError('bad format'));

      const promise = processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        source: 'shared-file',
        status: 'untranscribed',
      });
    });

    it('renders OWN_VOICE_DESCRIPTION for an own-persona audio-only plain webm, without calling STT', async () => {
      mockFetchAudioBuffer.mockResolvedValue(hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX));

      const result = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        authorRole: 'assistant',
      });

      expect(mockTranscribeAudio).not.toHaveBeenCalled();
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        description: OWN_VOICE_DESCRIPTION,
      });
      // The persona's own TTS is not someone else's recording.
      expect(result[0].attachment).not.toHaveProperty('source', 'shared-file');
    });

    it('renders the plain file stub for an own-persona non-webm file, without fetching', async () => {
      const result = await processAttachmentsParallel({
        attachments: [
          {
            url: 'https://example.com/doc.pdf',
            contentType: 'application/pdf',
            name: 'document.pdf',
            size: 50000,
          },
        ],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        authorRole: 'assistant',
      });

      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'document.pdf',
        contentType: 'application/pdf',
      });
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
    });

    it('never renders a File-typed preprocessed stub as a voice description; sniffs and transcribes instead', async () => {
      const buffer = hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX);
      mockFetchAudioBuffer.mockResolvedValue(buffer);
      mockTranscribeAudio.mockResolvedValue({
        text: 'transcribed for real',
        actualProvider: 'voice-engine',
      });

      const result = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.File,
            description: 'Unsupported file type: video/webm',
            originalUrl: plainWebm.url,
            metadata: plainWebm,
          },
        ],
      });

      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        durationSeconds: undefined,
        source: 'shared-file',
        description: 'transcribed for real',
      });
      expect(mockFetchAudioBuffer).toHaveBeenCalledTimes(1);
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
    });

    it('renders the STT result, not the stub, for a voice-flagged attachment with a File-typed preprocessed entry', async () => {
      const voiceFlagged = {
        url: 'https://example.com/voice-flagged.webm',
        contentType: 'video/webm',
        name: 'voice-flagged.webm',
        size: 4096,
        isVoiceMessage: true,
        duration: 6,
      };
      mockTranscribeAudio.mockResolvedValue({
        text: 'stt transcript',
        actualProvider: 'voice-engine',
      });

      const result = await processAttachmentsParallel({
        attachments: [voiceFlagged],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.File,
            description: 'Unsupported file type: video/webm',
            originalUrl: voiceFlagged.url,
            metadata: voiceFlagged,
          },
        ],
      });

      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'voice-flagged.webm',
        contentType: 'video/webm',
        durationSeconds: 6,
        description: 'stt transcript',
      });
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
    });

    it('reuses an Audio-typed preprocessed hit for a plain webm without any fetch or STT call', async () => {
      const result = await processAttachmentsParallel({
        attachments: [plainWebm],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Audio,
            description: 'Preprocessed transcript',
            originalUrl: plainWebm.url,
            metadata: plainWebm,
          },
        ],
      });

      expect(result[0].attachment).toEqual({
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        durationSeconds: undefined,
        source: 'shared-file',
        description: 'Preprocessed transcript',
      });
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('still renders the file stub for a non-webm file with an Audio-typed preprocessed hit', async () => {
      const pdf = {
        url: 'https://example.com/doc.pdf',
        contentType: 'application/pdf',
        name: 'document.pdf',
        size: 50000,
      };

      const result = await processAttachmentsParallel({
        attachments: [pdf],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        preprocessedAttachments: [
          {
            type: AttachmentType.Audio,
            description: 'Preprocessed transcript',
            originalUrl: pdf.url,
            metadata: pdf,
          },
        ],
      });

      expect(result[0].attachment).toEqual({
        kind: 'file',
        filename: 'document.pdf',
        contentType: 'application/pdf',
      });
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });
  });

  describe('visionUnavailable skip guard', () => {
    it('skips describeImage for un-preprocessed reference images and renders undescribed', async () => {
      mockDescribeImage.mockResolvedValue('should not be called');
      const image = {
        url: 'https://cdn.discordapp.com/attachments/1/2/unseen.png',
        contentType: 'image/png',
        name: 'unseen.png',
        size: 1024,
      };

      const result = await processAttachmentsParallel({
        attachments: [image],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        visionUnavailable: true,
      });

      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(rendered(result)).toEqual([
        {
          kind: 'image',
          filename: 'unseen.png',
          contentType: 'image/png',
          source: undefined,
          spoiler: undefined,
          status: 'undescribed',
        },
      ]);
    });

    it('serves a valid canonical positive cache hit when visionUnavailable is true without calling describeImage', async () => {
      mockDescribeImage.mockResolvedValue('should not be called');
      mockReadValidCachedDescription.mockResolvedValueOnce({
        description: 'A cached reference photo',
        model: 'google/gemma-4-31b-it',
      });
      const image = {
        id: '987654321098765432',
        url: 'https://cdn.discordapp.com/attachments/1/2/cached-ref.png',
        contentType: 'image/png',
        name: 'cached-ref.png',
        size: 1024,
      };

      const result = await processAttachmentsParallel({
        attachments: [image],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        visionUnavailable: true,
      });

      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(mockReadValidCachedDescription).toHaveBeenCalledWith(
        { attachmentId: '987654321098765432', url: image.url },
        image
      );
      expect(rendered(result)).toEqual([
        {
          kind: 'image',
          filename: 'cached-ref.png',
          contentType: 'image/png',
          source: undefined,
          spoiler: undefined,
          description: 'A cached reference photo',
        },
      ]);
    });

    it('still uses preprocessed image descriptions and processes voice/file attachments when visionUnavailable is true', async () => {
      const preImage = {
        url: 'https://cdn.discordapp.com/attachments/1/2/cached.png',
        contentType: 'image/png',
        name: 'cached.png',
        size: 1024,
      };
      const voice = {
        url: 'https://cdn.discordapp.com/attachments/1/2/clip.ogg',
        contentType: 'audio/ogg',
        name: 'clip.ogg',
        size: 2048,
        isVoiceMessage: true,
        duration: 5,
      };
      const doc = {
        url: 'https://cdn.discordapp.com/attachments/1/2/spec.pdf',
        contentType: 'application/pdf',
        name: 'spec.pdf',
        size: 4096,
      };
      mockTranscribeAudio.mockResolvedValue({
        text: 'transcribed clip',
        actualProvider: 'voice-engine',
      });

      const result = await processAttachmentsParallel({
        attachments: [preImage, voice, doc],
        referenceNumber: 1,
        personality: mockPersonality,
        isGuestMode: false,
        visionUnavailable: true,
        preprocessedAttachments: [
          {
            type: AttachmentType.Image,
            description: 'Already described image',
            originalUrl: preImage.url,
            metadata: preImage,
          },
        ],
      });

      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(rendered(result)).toEqual([
        {
          kind: 'image',
          filename: 'cached.png',
          contentType: 'image/png',
          source: undefined,
          spoiler: undefined,
          description: 'Already described image',
        },
        {
          kind: 'voice',
          filename: 'clip.ogg',
          contentType: 'audio/ogg',
          durationSeconds: 5,
          source: undefined,
          spoiler: undefined,
          description: 'transcribed clip',
        },
        {
          kind: 'file',
          filename: 'spec.pdf',
          contentType: 'application/pdf',
          spoiler: undefined,
        },
      ]);
    });
  });
});
