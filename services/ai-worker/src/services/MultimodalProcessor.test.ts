/**
 * Tests for Multimodal Processor
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { describeImage, transcribeAudio, processAttachments } from './MultimodalProcessor.js';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import { AttachmentType, CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { UnsupportedAudioFormatError } from '@tzurot/common-types/utils/errors';
import {
  visionAuthFailFastDescription,
  type ResolveVisionConfigOptions,
} from './multimodal/visionAuthResolver.js';
import type { ApiKeyResolver } from './ApiKeyResolver.js';
import { generateFromInvokeMock } from '@tzurot/test-utils/invokeMockChatModel';
import {
  hexToArrayBuffer,
  CHROMIUM_AUDIO_WEBM_PREFIX_HEX,
  FFMPEG_AV_WEBM_PREFIX_HEX,
} from '../test/mocks/fixtures/webmHeaders.js';
import { PLAIN_WEBM_SNIFF_MAX_BYTES } from './multimodal/plainWebmAudioSniff.js';
import { VISION_ATTACHMENT_CONCURRENCY } from './multimodal/constants.js';

// Use vi.hoisted() to create mocks that persist across test resets
const {
  mockModelInvoke,
  mockCreateChatModel,
  mockTranscribeAudio,
  mockFetchAudioBuffer,
  mockCheckModelVisionSupport,
  mockVisionCacheGet,
  mockVisionCacheStore,
  mockVisionCacheGetFailure,
  mockVisionCacheStoreFailure,
  mockDescribeImageWithFallback,
} = vi.hoisted(() => ({
  mockModelInvoke: vi.fn(),
  mockCreateChatModel: vi.fn(),
  mockTranscribeAudio: vi.fn(),
  mockFetchAudioBuffer: vi.fn(),
  mockCheckModelVisionSupport: vi.fn(),
  mockVisionCacheGet: vi.fn(),
  mockVisionCacheStore: vi.fn(),
  mockVisionCacheGetFailure: vi.fn(),
  mockVisionCacheStoreFailure: vi.fn(),
  mockDescribeImageWithFallback: vi.fn(),
}));

// Runtime system settings. The sticker path reads `fallbackVisionModel` to pin
// the model that writes a permanent shared-asset description.
const { systemSettingMock } = vi.hoisted(() => ({
  systemSettingMock: vi.fn<(key: string) => unknown>(),
}));

vi.mock('@tzurot/common-types/services/SystemSettingsService', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/services/SystemSettingsService')
  >('@tzurot/common-types/services/SystemSettingsService');
  return {
    ...actual,
    getSystemSetting: (key: string) => systemSettingMock(key),
  };
});

// Mock the Phase-4 fallback wrapper so we can assert processAttachments ROUTES the
// visionAuth bundle to it (rather than the single-model describeImage). This is the seam
// where dropping visionAuth silently breaks the extended-context path.
vi.mock('./multimodal/describeImageWithFallback.js', () => ({
  describeImageWithFallback: (...args: unknown[]) => mockDescribeImageWithFallback(...args),
}));

// Mock ModelFactory (used by VisionProcessor)
vi.mock('./multimodal/../ModelFactory.js', () => ({
  createChatModel: (...args: unknown[]) => mockCreateChatModel(...args),
}));

// Mock apiErrorParser (used by VisionProcessor and MultimodalProcessor)
vi.mock('../utils/apiErrorParser.js', () => ({
  parseApiError: (error: unknown) => ({
    category: 'transient',
    type: 'UNKNOWN',
    statusCode: undefined,
    shouldRetry: true,
    technicalMessage: error instanceof Error ? error.message : String(error),
    referenceId: 'test-ref',
    requestId: undefined,
  }),
  shouldRetryError: () => true,
}));

// Mock AudioProcessor — orchestrator tests shouldn't test STT internals
vi.mock('./multimodal/AudioProcessor.js', () => ({
  transcribeAudio: (...args: unknown[]) => mockTranscribeAudio(...args),
  fetchAudioBuffer: (...args: unknown[]) => mockFetchAudioBuffer(...args),
}));

// Mock the image-materialization step so these tests exercise vision-call
// behavior without depending on a real network fetch. A generic rejection
// mirrors the non-Discord-CDN-dead fallback path (falls back to the
// original attachment URL, provider call still runs) — the behavior these
// tests are actually about.
vi.mock('../utils/imageToDataUrl.js', () => ({
  downloadImageToDataUrl: vi.fn().mockRejectedValue(new Error('network unavailable in test')),
}));

// Mock redis module (VisionProcessor uses checkModelVisionSupport and visionDescriptionCache)
vi.mock('../redis.js', () => ({
  checkModelVisionSupport: mockCheckModelVisionSupport,
  visionDescriptionCache: {
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
    get: mockVisionCacheGet,
    // Backed by the same mock (`null` by default; canonical-hit tests return `{ description, model }`).
    getCanonical: mockVisionCacheGet,
    store: mockVisionCacheStore,
    getFailure: mockVisionCacheGetFailure,
    storeFailure: mockVisionCacheStoreFailure,
  },
}));

describe('MultimodalProcessor', () => {
  const mockPersonality: LoadedPersonality = {
    id: 'test-personality',
    name: 'Test',
    displayName: 'Test Bot',
    slug: 'test',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'Test prompt',
    model: 'gpt-4-vision-preview',
    provider: 'openrouter',
    visionModel: 'gpt-4-vision-preview',
    temperature: 0.7,
    maxTokens: 1000,
    contextWindowTokens: 8000,
    characterInfo: 'A test personality',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchAudioBuffer.mockReset();

    // Pin only the operator vision floor; every other key keeps its real
    // registry fallback. A blanket stub would hand model-valued settings a
    // boolean, which breaks selectVisionModel for the non-sticker tests.
    systemSettingMock.mockImplementation((key: string) =>
      key === 'fallbackVisionModel'
        ? 'operator/paid-vision-model'
        : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS]
    );

    // Reset mock implementations to default
    mockModelInvoke.mockResolvedValue({
      content: 'Mocked image description',
    });

    mockCreateChatModel.mockReturnValue({
      model: { generate: generateFromInvokeMock(mockModelInvoke) },
      modelName: 'test-model',
    });

    // Mock transcribeAudio to return transcription result with actualProvider
    mockTranscribeAudio.mockResolvedValue({
      text: 'Mocked transcription',
      actualProvider: 'voice-engine',
    });

    // Reset redis mocks to default
    mockCheckModelVisionSupport.mockResolvedValue(false); // Default to no vision support
    mockVisionCacheGet.mockResolvedValue(null); // Default: cache miss
    mockVisionCacheStore.mockResolvedValue(undefined);
    mockVisionCacheGetFailure.mockResolvedValue(null); // Default: no failure cached
    mockVisionCacheStoreFailure.mockResolvedValue(undefined);
    mockDescribeImageWithFallback.mockResolvedValue({
      description: 'Fallback-loop description',
      attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('describeImage', () => {
    const mockAttachment = {
      url: 'https://cdn.discordapp.com/image.png',
      contentType: 'image/png',
      name: 'image.png',
    };

    it('should describe an image successfully', async () => {
      const result = await describeImage(mockAttachment, mockPersonality);

      expect(result).toBe('Mocked image description');
    });

    it('should use fallback vision model when personality has no vision model', async () => {
      const personalityNoVision: LoadedPersonality = {
        ...mockPersonality,
        visionModel: undefined,
        model: 'gpt-4', // Model without vision support
      };

      const result = await describeImage(mockAttachment, personalityNoVision);

      // Should use fallback vision model and return description
      expect(result).toBe('Mocked image description');
      expect(typeof result).toBe('string');
    });

    it('should handle vision model errors gracefully', async () => {
      mockModelInvoke.mockRejectedValue(new Error('Vision API error'));

      await expect(describeImage(mockAttachment, mockPersonality)).rejects.toThrow(
        'Vision API error'
      );
    });
  });

  describe('transcribeAudio', () => {
    it('should transcribe audio successfully', async () => {
      const attachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
      };

      const result = await transcribeAudio(attachment, { provider: 'voice-engine' });

      expect(result.text).toBe('Mocked transcription');
      expect(result.actualProvider).toBe('voice-engine');
      expect(mockTranscribeAudio).toHaveBeenCalledWith(attachment, { provider: 'voice-engine' });
    });

    it('should handle transcription errors', async () => {
      const attachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/audio.ogg',
        name: 'audio.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
      };

      mockTranscribeAudio.mockRejectedValue(new Error('No STT provider available'));

      await expect(transcribeAudio(attachment, { provider: 'voice-engine' })).rejects.toThrow(
        'No STT provider available'
      );
    });
  });

  describe('processAttachments', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should process single image attachment successfully', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      // Fast-forward timers for any potential retries
      await vi.runAllTimersAsync();

      const results = await promise;

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.Image,
        description: 'Mocked image description',
        originalUrl: 'https://cdn.discordapp.com/image1.png',
      });
    });

    it('routes an image through describeImageWithFallback when visionAuth is provided', async () => {
      // Wrapper is mocked → no retry timers needed.
      vi.useRealTimers();
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];
      const visionAuth: ResolveVisionConfigOptions = {
        personality: mockPersonality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: {
          resolveApiKey: vi.fn(),
          tryResolveUserKey: vi.fn(),
        } as unknown as ApiKeyResolver,
      };

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        visionAuth,
      });

      // The visionAuth bundle MUST reach describeImageWithFallback — dropping it silently
      // falls back to single-model describeImage (inert loop + BYOK-key regression).
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        attachments[0],
        mockPersonality,
        visionAuth,
        expect.objectContaining({ loggingContext: expect.any(Object) })
      );
      expect(results[0]).toMatchObject({
        type: AttachmentType.Image,
        description: 'Fallback-loop description',
        attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
      });
    });

    it('carries a null attribution through when the fallback chain terminates on a placeholder', async () => {
      // Wrapper is mocked → no retry timers needed.
      vi.useRealTimers();
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];
      const visionAuth: ResolveVisionConfigOptions = {
        personality: mockPersonality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: {
          resolveApiKey: vi.fn(),
          tryResolveUserKey: vi.fn(),
        } as unknown as ApiKeyResolver,
      };

      // A chain-exhausted / terminate-category result resolves with a placeholder
      // description and `attribution: null` — that null must reach the row
      // distinguishably from "absent". A `?? undefined` on the assignment would be
      // invisible to any assertion weaker than `toBeNull()`.
      mockDescribeImageWithFallback.mockResolvedValue({
        description: '[Image unavailable: vision unavailable]',
        attribution: null,
      });

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        visionAuth,
      });

      expect(results[0].attribution).toBeNull();
    });

    it('retries a transiently exhausted vision placeholder once after delay and succeeds on attempt 2', async () => {
      vi.useFakeTimers();
      try {
        const attachments: AttachmentMetadata[] = [
          {
            url: 'https://cdn.discordapp.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ];
        const visionAuth: ResolveVisionConfigOptions = {
          personality: mockPersonality,
          mainProvider: undefined,
          mainApiKey: undefined,
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: {
            resolveApiKey: vi.fn(),
            tryResolveUserKey: vi.fn(),
          } as unknown as ApiKeyResolver,
        };

        mockDescribeImageWithFallback
          .mockResolvedValueOnce({
            description: '[Image "image1.png" was shared but couldn\'t be processed right now]',
            attribution: null,
            failureKind: 'transient',
          })
          .mockResolvedValueOnce({
            description: 'A calm sunset over the water',
            attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
          });

        const pending = processAttachments(attachments, mockPersonality, {
          isGuestMode: false,
          visionAuth,
        });

        await vi.advanceTimersByTimeAsync(0);
        expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1000);
        const results = await pending;

        expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(2);
        expect(results[0]).toMatchObject({
          type: AttachmentType.Image,
          description: 'A calm sunset over the water',
          attribution: { model: 'qwen/qwen3.5-397b-a17b', fromCache: false },
        });
        expect(results[0].processingFailed).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('caps transiently exhausted retries at one re-attempt, preserves placeholder, and sets processingFailed', async () => {
      vi.useFakeTimers();
      try {
        const attachments: AttachmentMetadata[] = [
          {
            url: 'https://cdn.discordapp.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ];
        const visionAuth: ResolveVisionConfigOptions = {
          personality: mockPersonality,
          mainProvider: undefined,
          mainApiKey: undefined,
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: {
            resolveApiKey: vi.fn(),
            tryResolveUserKey: vi.fn(),
          } as unknown as ApiKeyResolver,
        };

        const placeholder = '[Image "image1.png" was shared but couldn\'t be processed right now]';
        mockDescribeImageWithFallback.mockResolvedValue({
          description: placeholder,
          attribution: null,
          failureKind: 'transient',
        });

        const pending = processAttachments(attachments, mockPersonality, {
          isGuestMode: false,
          visionAuth,
        });

        await vi.runAllTimersAsync();
        const results = await pending;

        expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(2);
        expect(results[0]).toMatchObject({
          type: AttachmentType.Image,
          description: placeholder,
          attribution: null,
          processingFailed: true,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry a permanently failed vision placeholder and preserves it with processingFailed', async () => {
      vi.useFakeTimers();
      try {
        const attachments: AttachmentMetadata[] = [
          {
            url: 'https://cdn.discordapp.com/image1.png',
            name: 'image1.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 1024,
          },
        ];
        const visionAuth: ResolveVisionConfigOptions = {
          personality: mockPersonality,
          mainProvider: undefined,
          mainApiKey: undefined,
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: {
            resolveApiKey: vi.fn(),
            tryResolveUserKey: vi.fn(),
          } as unknown as ApiKeyResolver,
        };

        const placeholder = '[Image "image1.png" was shared but couldn\'t be processed]';
        mockDescribeImageWithFallback.mockResolvedValue({
          description: placeholder,
          attribution: null,
          failureKind: 'permanent',
        });

        const pending = processAttachments(attachments, mockPersonality, {
          isGuestMode: false,
          visionAuth,
        });
        await vi.runAllTimersAsync();
        const results = await pending;

        expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(1);
        expect(results[0]).toMatchObject({
          type: AttachmentType.Image,
          description: placeholder,
          attribution: null,
          processingFailed: true,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('attributes a single-model describe when no visionAuth bundle is supplied', async () => {
      // No visionAuth → processAttachments takes the single-model describeImage
      // branch, whose `onAttribution` callback is the ONLY way the model that
      // actually produced the description reaches this row — a dropped
      // callback silently yields a null attribution.
      vi.useRealTimers();
      mockCheckModelVisionSupport.mockResolvedValue(true);
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(mockDescribeImageWithFallback).not.toHaveBeenCalled();
      expect(results[0].attribution).not.toBeNull();
      // The single-model branch attributes to the personality's own resolved
      // vision model (selectVisionModel), not the mocked chat model's name.
      expect(results[0].attribution).toEqual(
        expect.objectContaining({ model: 'gpt-4-vision-preview', fromCache: false })
      );
    });

    it('funds a STICKER description from the instance, not the triggering user', async () => {
      // A sticker description is keyed by an immutable snowflake, so it is
      // written once and read by everyone forever. Under first-sighter-pays,
      // whoever sights it first would decide — via their key's model — how well
      // it is described for every future reader. The user-attributed inputs
      // must therefore be cleared before the call.
      vi.useRealTimers();
      const stickerAttachment: AttachmentMetadata = {
        id: '111222333444555666',
        url: 'https://cdn.discordapp.com/stickers/111222333444555666.png',
        name: 'partyblob',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        isSticker: true,
      };
      const byokAuth: ResolveVisionConfigOptions = {
        personality: mockPersonality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'sk-user-byok-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: {
          resolveApiKey: vi.fn(),
          tryResolveUserKey: vi.fn(),
        } as unknown as ApiKeyResolver,
      };

      await processAttachments([stickerAttachment], mockPersonality, {
        isGuestMode: false,
        visionAuth: byokAuth,
      });

      // Assert across the seam: what CROSSES to the describe call is the
      // instance-funded shape, regardless of what the caller resolved.
      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        stickerAttachment,
        mockPersonality,
        expect.objectContaining({
          isGuestMode: true,
          userId: undefined,
          mainApiKey: undefined,
          mainProvider: undefined,
        }),
        expect.objectContaining({ loggingContext: expect.any(Object) })
      );
    });

    it('pins a STICKER to the operator-configured vision model', async () => {
      // The trap this guards: `asInstanceFundedAuth` sets `isGuestMode: true`
      // for auth routing, but that flag is ALSO the tier selector — without an
      // explicit model override, selectVisionModel free-forces every sticker
      // onto the free floor, and the snowflake cache makes that permanent.
      vi.useRealTimers();
      const stickerAttachment: AttachmentMetadata = {
        id: '111222333444555666',
        url: 'https://cdn.discordapp.com/stickers/111222333444555666.png',
        name: 'partyblob',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        isSticker: true,
      };

      await processAttachments([stickerAttachment], mockPersonality, {
        isGuestMode: false,
        visionAuth: {
          personality: mockPersonality,
          mainProvider: AIProvider.OpenRouter,
          mainApiKey: 'sk-user-byok-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: {
            resolveApiKey: vi.fn(),
            tryResolveUserKey: vi.fn(),
          } as unknown as ApiKeyResolver,
        },
      });

      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        stickerAttachment,
        mockPersonality,
        expect.anything(),
        expect.objectContaining({ model: 'operator/paid-vision-model' })
      );
    });

    it('forwards an explicit caller model to the fallback chain for a NON-sticker', async () => {
      // Latent coupling, pinned so it can't drift: the shared-dispatch refactor
      // made this branch forward `model` to describeImageWithFallback, which it
      // previously never received. No caller supplies `model` AND `visionAuth`
      // together today, so this is a no-op in production — but if one ever does,
      // the explicit model must win over selectVisionModel's dynamic resolution,
      // which is what the field's own contract promises.
      vi.useRealTimers();
      const imageAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/image1.png',
        name: 'image1.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
      };

      await processAttachments([imageAttachment], mockPersonality, {
        isGuestMode: false,
        model: 'caller/explicit-model',
        visionAuth: {
          personality: mockPersonality,
          mainProvider: AIProvider.OpenRouter,
          mainApiKey: 'sk-user-byok-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: {
            resolveApiKey: vi.fn(),
            tryResolveUserKey: vi.fn(),
          } as unknown as ApiKeyResolver,
        },
      });

      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        imageAttachment,
        mockPersonality,
        expect.anything(),
        expect.objectContaining({ model: 'caller/explicit-model' })
      );
    });

    it('leaves a NON-sticker image on the caller-resolved auth', async () => {
      // The mirror case: clearing auth for ordinary attachments would silently
      // move every user's image description onto the system key.
      vi.useRealTimers();
      const imageAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/image1.png',
        name: 'image1.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
      };
      const byokAuth: ResolveVisionConfigOptions = {
        personality: mockPersonality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'sk-user-byok-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: {
          resolveApiKey: vi.fn(),
          tryResolveUserKey: vi.fn(),
        } as unknown as ApiKeyResolver,
      };

      await processAttachments([imageAttachment], mockPersonality, {
        isGuestMode: false,
        visionAuth: byokAuth,
      });

      expect(mockDescribeImageWithFallback).toHaveBeenCalledWith(
        imageAttachment,
        mockPersonality,
        byokAuth,
        expect.objectContaining({ loggingContext: expect.any(Object) })
      );
    });

    it('should process single audio attachment successfully', async () => {
      // Use real timers for this test - we're not testing timeout logic
      vi.useRealTimers();

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/audio1.ogg',
          name: 'audio1.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
      ];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(1);
      expect(results[0].type).toBe(AttachmentType.Audio);
      expect(results[0].originalUrl).toBe('https://cdn.discordapp.com/audio1.ogg');

      // Restore fake timers for subsequent tests
      vi.useFakeTimers();
    });

    it('returns an honest File stub for unsupported types without calling any processor', async () => {
      // The regression shape: a soundless screen-recording video used to fall
      // into the failure-mapping and read as "Audio transcription failed".
      vi.useRealTimers();

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/screen-recording.mp4',
          name: 'screen-recording.mp4',
          contentType: 'video/mp4',
          size: 4096,
        },
      ];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.File,
        description: 'Attachment type video/mp4 is not supported — content not analyzed',
        originalUrl: 'https://cdn.discordapp.com/screen-recording.mp4',
      });
      // Neither paid boundary may fire for an unsupported type.
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
      expect(results[0].description).not.toContain('transcription failed');

      vi.useFakeTimers();
    });

    it('routes a plain video/webm upload whose bytes are audio-only WebM to STT', async () => {
      vi.useRealTimers();

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/voice-message.ogg',
          name: 'voice-message.ogg',
          contentType: 'video/webm',
          size: 4096,
        },
      ];
      const bytes = hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX);
      mockFetchAudioBuffer.mockResolvedValue(bytes);
      mockTranscribeAudio.mockResolvedValue({
        text: 'plain webm transcript',
        actualProvider: 'voice-engine',
      });

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(1);
      expect(results[0].type).toBe(AttachmentType.Audio);
      expect(results[0].description).toBe('plain webm transcript');
      expect(mockTranscribeAudio).toHaveBeenCalledWith(
        attachments[0],
        { provider: 'voice-engine' },
        bytes
      );

      vi.useFakeTimers();
    });

    it('keeps the file stub for a plain video/webm upload with a video track', async () => {
      vi.useRealTimers();

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/clip.webm',
          name: 'clip.webm',
          contentType: 'video/webm',
          size: 4096,
        },
      ];
      mockFetchAudioBuffer.mockResolvedValue(hexToArrayBuffer(FFMPEG_AV_WEBM_PREFIX_HEX));

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.File,
        description: 'Attachment type video/webm is not supported — content not analyzed',
      });
      expect(mockTranscribeAudio).not.toHaveBeenCalled();

      vi.useFakeTimers();
    });

    it('keeps the file stub without fetching when a plain video/webm upload is over the sniff cap', async () => {
      vi.useRealTimers();

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/clip.webm',
          name: 'clip.webm',
          contentType: 'video/webm',
          size: PLAIN_WEBM_SNIFF_MAX_BYTES + 1,
        },
      ];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.File,
        description: 'Attachment type video/webm is not supported — content not analyzed',
      });
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).not.toHaveBeenCalled();

      vi.useFakeTimers();
    });

    it('should process multiple attachments in parallel', async () => {
      // Use real timers for this test - we're not testing timeout logic
      vi.useRealTimers();

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
        {
          url: 'https://cdn.discordapp.com/image2.png',
          name: 'image2.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
        {
          url: 'https://cdn.discordapp.com/audio1.ogg',
          name: 'audio1.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
      ];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(3);
      expect(results[0].type).toBe(AttachmentType.Image);
      expect(results[1].type).toBe(AttachmentType.Image);
      expect(results[2].type).toBe(AttachmentType.Audio);

      // Restore fake timers for subsequent tests
      vi.useFakeTimers();
    });

    it('should retry failed attachments and eventually succeed', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      mockModelInvoke
        .mockRejectedValueOnce(new Error('Temporary error'))
        .mockRejectedValueOnce(new Error('Temporary error'))
        .mockResolvedValueOnce({ content: 'Success after retries' });

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      // Fast-forward through retry delays
      await vi.runAllTimersAsync();

      const results = await promise;

      expect(results).toHaveLength(1);
      expect(results[0].description).toBe('Success after retries');
      expect(mockModelInvoke).toHaveBeenCalledTimes(3);
    });

    it('should provide fallback description with error category for permanently failed attachments', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      mockModelInvoke.mockRejectedValue(new Error('Permanent failure'));

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      // Fast-forward through all retry attempts
      await vi.runAllTimersAsync();

      const results = await promise;

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.Image,
        originalUrl: 'https://cdn.discordapp.com/image1.png',
      });
      // Fallback now includes attempt count and error category
      expect(results[0].description).toMatch(/Image processing failed after \d+ attempts \(/);
      expect(results[0].description).toContain('transient');
      expect(results[0].processingFailed).toBe(true);
      expect(mockModelInvoke).toHaveBeenCalledTimes(3);
    });

    it('should handle mixed success and failure in parallel processing', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image1.png',
          name: 'image1.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
        {
          url: 'https://cdn.discordapp.com/image2.png',
          name: 'image2.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      mockModelInvoke.mockImplementation((messages: any) => {
        // Extract URL from the message content to identify which attachment
        const imageUrl = messages[messages.length - 1]?.content?.find(
          (c: any) => c.type === 'image_url'
        )?.image_url?.url;

        // First attachment (image1.png) succeeds immediately
        // Second attachment (image2.png) fails all attempts
        if (imageUrl?.includes('image1.png')) {
          return Promise.resolve({ content: 'Success' });
        } else {
          return Promise.reject(new Error('Permanent failure'));
        }
      });

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      await vi.runAllTimersAsync();

      const results = await promise;

      expect(results).toHaveLength(2);
      expect(results[0].description).toBe('Success');
      // Fallback includes error category
      expect(results[1].description).toMatch(/Image processing failed after \d+ attempts \(/);
    });

    it('should handle audio attachment failures with appropriate fallback', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/audio1.ogg',
          name: 'audio1.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
      ];

      mockTranscribeAudio.mockRejectedValue(new Error('Network error'));

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      await vi.runAllTimersAsync();

      const results = await promise;

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.Audio,
        originalUrl: 'https://cdn.discordapp.com/audio1.ogg',
      });
      // Fallback includes error category
      expect(results[0].description).toMatch(/Audio transcription failed after \d+ attempts \(/);
      // The notice is flagged so the audio render skips the transcript wrapper
      expect(results[0].processingFailed).toBe(true);
    });

    it('routes a voice-flagged image/* attachment to STT, not vision', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/voice.png',
          name: 'voice.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 2048,
          isVoiceMessage: true,
        },
      ];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(mockModelInvoke).not.toHaveBeenCalled();
      expect(mockDescribeImageWithFallback).not.toHaveBeenCalled();
      expect(results[0]).toMatchObject({
        type: AttachmentType.Audio,
        description: 'Mocked transcription',
      });
    });

    it('maps a failed voice-flagged image/* attachment to the Audio fallback wording', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/voice.png',
          name: 'voice.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 2048,
          isVoiceMessage: true,
        },
      ];

      mockTranscribeAudio.mockRejectedValue(new Error('Network error'));

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      await vi.runAllTimersAsync();

      const results = await promise;

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(3);
      expect(mockModelInvoke).not.toHaveBeenCalled();
      expect(results[0]).toMatchObject({
        type: AttachmentType.Audio,
        originalUrl: 'https://cdn.discordapp.com/voice.png',
      });
      expect(results[0].description).toMatch(/Audio transcription failed after 3 attempts \(/);
    });

    it('fast-fails a deterministic UnsupportedAudioFormatError instead of retrying', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/audio1.ogg',
          name: 'audio1.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 2048,
        },
      ];

      mockTranscribeAudio.mockRejectedValue(new UnsupportedAudioFormatError('bad format'));

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      await vi.runAllTimersAsync();

      const results = await promise;

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        type: AttachmentType.Audio,
        originalUrl: 'https://cdn.discordapp.com/audio1.ogg',
      });
      expect(results[0].description).toMatch(/Audio transcription failed after 1 attempts \(/);
    });

    it('should process empty attachment array', async () => {
      const attachments: AttachmentMetadata[] = [];

      const results = await processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
      });

      expect(results).toHaveLength(0);
    });
  });

  describe('vision concurrency bound', () => {
    it('keeps at most VISION_ATTACHMENT_CONCURRENCY vision walks in flight for a 10-image message and processes every attachment', async () => {
      // Each fallback-loop call parks until released, so the in-flight count is observable.
      const release: Array<() => void> = [];
      let inFlight = 0;
      let maxInFlight = 0;
      mockDescribeImageWithFallback.mockImplementation(
        () =>
          new Promise(resolve => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            release.push(() => {
              inFlight--;
              resolve({
                description: 'image description',
                attribution: { model: 'test-model', fromCache: false },
              });
            });
          })
      );

      const attachments: AttachmentMetadata[] = Array.from({ length: 10 }, (_, i) => ({
        url: `https://cdn.discordapp.com/img${i}.png`,
        name: `img${i}.png`,
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 1024,
      }));
      const visionAuth = {
        personality: mockPersonality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'sk-user-byok-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: {
          resolveApiKey: vi.fn(),
          tryResolveUserKey: vi.fn(),
        } as unknown as ApiKeyResolver,
      };

      const pending = processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        visionAuth,
      });

      for (let i = 0; i < 50; i++) {
        await Promise.resolve();
      }
      expect(release).toHaveLength(VISION_ATTACHMENT_CONCURRENCY);

      let released = 0;
      while (release.length > 0) {
        release.shift()?.();
        released++;
        for (let i = 0; i < 50; i++) {
          await Promise.resolve();
        }
      }

      const results = await pending;
      expect(released).toBe(10);
      expect(maxInFlight).toBe(VISION_ATTACHMENT_CONCURRENCY);
      expect(mockDescribeImageWithFallback).toHaveBeenCalledTimes(10);
      expect(results).toHaveLength(10);
    });
  });

  describe('skipNegativeCache passthrough', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should skip negative cache during processAttachments retries', async () => {
      // Set up a transient failure in the negative cache
      mockVisionCacheGetFailure.mockResolvedValue({
        category: 'rate_limit',
        permanent: false,
      });

      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });
      await vi.runAllTimersAsync();
      const results = await promise;

      // With skipNegativeCache: true, the negative cache should NOT prevent the API call
      expect(results).toHaveLength(1);
      expect(results[0].description).toBe('Mocked image description');
      expect(mockModelInvoke).toHaveBeenCalled();
    });
  });

  describe('BYOK API key integration', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mockCreateChatModel.mockClear();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should pass userApiKey to createChatModel for image processing', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      const userApiKey = 'user-test-key-12345';
      const promise = processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        userApiKey,
      });

      await vi.runAllTimersAsync();
      await promise;

      // Verify createChatModel was called with the user's API key
      expect(mockCreateChatModel).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: userApiKey,
        })
      );
    });

    it('never bills a STICKER to the user key, even with no visionAuth bundle', async () => {
      // Several callers omit the visionAuth bundle entirely (DependencyStep's
      // legacy branch, ConversationInputProcessor's defensive branch). The
      // instance-funded rule has to hold on those paths too, or a resolver
      // hiccup silently reverts a permanent shared artifact to first-sighter
      // -pays — with no error and no log line to notice it by.
      const attachments: AttachmentMetadata[] = [
        {
          id: '111222333444555666',
          url: 'https://cdn.discordapp.com/stickers/111222333444555666.png',
          name: 'partyblob',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          isSticker: true,
        },
      ];

      const promise = processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        userApiKey: 'user-test-key-12345',
      });

      await vi.runAllTimersAsync();
      await promise;

      expect(mockCreateChatModel).toHaveBeenCalled();
      const constructorArg = mockCreateChatModel.mock.calls[0][0] as { apiKey?: string };
      expect(constructorArg.apiKey).not.toBe('user-test-key-12345');
    });

    it('does not pair a STICKER with the personality-resolved provider', async () => {
      // The caller resolves `visionProvider` for the PERSONALITY's vision model.
      // A shared asset uses the operator's model instead, so carrying that
      // provider through pairs a model with the wrong route — describeImage
      // prefers an explicit provider over deriving one, so the mismatch reaches
      // createChatModel and fails at the API rather than describing anything.
      const attachments: AttachmentMetadata[] = [
        {
          id: '111222333444555666',
          url: 'https://cdn.discordapp.com/stickers/111222333444555666.png',
          name: 'partyblob',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          isSticker: true,
        },
      ];

      const promise = processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        userApiKey: 'user-test-key-12345',
        visionProvider: AIProvider.ZaiCoding,
        model: 'personality/own-vision-model',
      });

      await vi.runAllTimersAsync();
      await promise;

      expect(mockCreateChatModel).toHaveBeenCalled();
      const constructorArg = mockCreateChatModel.mock.calls[0][0] as {
        provider?: string;
        modelName?: string;
        apiKey?: string;
      };
      // Not the caller's provider, and not the caller's model or key either —
      // the whole dispatch set is replaced together.
      expect(constructorArg.provider).not.toBe(AIProvider.ZaiCoding);
      expect(constructorArg.apiKey).not.toBe('user-test-key-12345');
    });

    it('should use system key when userApiKey is undefined', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: false });

      await vi.runAllTimersAsync();
      await promise;

      // Verify createChatModel was called (with undefined apiKey → system key from config)
      expect(mockCreateChatModel).toHaveBeenCalled();
      const constructorArg = mockCreateChatModel.mock.calls[0][0];
      expect(constructorArg.apiKey).toBeUndefined();
    });

    it('should pass isGuestMode flag through for guest users', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      // Guest mode with no user API key
      const promise = processAttachments(attachments, mockPersonality, { isGuestMode: true });

      await vi.runAllTimersAsync();
      await promise;

      // Guest mode should still process images (using free vision models)
      expect(mockCreateChatModel).toHaveBeenCalled();
    });

    it('should use BYOK key even when isGuestMode is false', async () => {
      const attachments: AttachmentMetadata[] = [
        {
          url: 'https://cdn.discordapp.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 1024,
        },
      ];

      const userApiKey = 'user-test-key-67890';
      const promise = processAttachments(attachments, mockPersonality, {
        isGuestMode: false,
        userApiKey,
      });

      await vi.runAllTimersAsync();
      await promise;

      // BYOK user should have their key used
      expect(mockCreateChatModel).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: userApiKey,
        })
      );
    });

    it('skips describeImage and returns visionAuthFailFastDescription when visionUnavailable is true', async () => {
      const imageAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/photo.png',
        name: 'photo.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 1024,
      };
      const audioAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/voice.ogg',
        name: 'voice.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 2048,
        isVoiceMessage: true,
        duration: 4,
      };
      const fileAttachment: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/doc.pdf',
        name: 'doc.pdf',
        contentType: 'application/pdf',
        size: 4096,
      };
      mockTranscribeAudio.mockResolvedValue({
        text: 'hello voice',
        actualProvider: 'voice-engine',
      });

      const promise = processAttachments(
        [imageAttachment, audioAttachment, fileAttachment],
        mockPersonality,
        {
          isGuestMode: false,
          visionUnavailable: true,
        }
      );

      await vi.runAllTimersAsync();
      const results = await promise;

      expect(mockCreateChatModel).not.toHaveBeenCalled();
      expect(mockDescribeImageWithFallback).not.toHaveBeenCalled();
      expect(results[0]).toEqual({
        type: AttachmentType.Image,
        description: visionAuthFailFastDescription('photo.png'),
        originalUrl: imageAttachment.url,
        metadata: imageAttachment,
        attribution: null,
        processingFailed: true,
      });
      expect(results[1]).toMatchObject({
        type: AttachmentType.Audio,
        description: 'hello voice',
      });
      expect(results[2]).toMatchObject({
        type: AttachmentType.File,
      });
    });

    it('serves a valid canonical positive cache hit when visionUnavailable is true without calling any model', async () => {
      mockVisionCacheGet.mockResolvedValue({
        description: 'A warm sunset over mountains',
        model: 'google/gemma-4-31b-it',
      });
      const imageAttachment: AttachmentMetadata = {
        id: '123456789012345678',
        url: 'https://cdn.discordapp.com/sunset.png',
        name: 'sunset.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 1024,
      };

      const promise = processAttachments([imageAttachment], mockPersonality, {
        isGuestMode: false,
        visionUnavailable: true,
      });

      await vi.runAllTimersAsync();
      const results = await promise;

      expect(mockCreateChatModel).not.toHaveBeenCalled();
      expect(mockDescribeImageWithFallback).not.toHaveBeenCalled();
      expect(results[0]).toEqual({
        type: AttachmentType.Image,
        description: 'A warm sunset over mountains',
        originalUrl: imageAttachment.url,
        metadata: imageAttachment,
        attribution: { model: 'google/gemma-4-31b-it', fromCache: true },
      });
    });

    it('still processes instance-funded stickers even when visionUnavailable is true', async () => {
      systemSettingMock.mockImplementation(key =>
        key === 'fallbackVisionModel' ? SYSTEM_SETTINGS_FALLBACKS.fallbackVisionModel : undefined
      );
      const sticker: AttachmentMetadata = {
        url: 'https://media.discordapp.net/stickers/999.png',
        name: 'wave.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 512,
        isSticker: true,
      };

      const promise = processAttachments([sticker], mockPersonality, {
        isGuestMode: false,
        visionUnavailable: true,
      });

      await vi.runAllTimersAsync();
      await promise;

      expect(mockCreateChatModel).toHaveBeenCalledTimes(1);
    });
  });

  describe('bot-paid marker (botPays) on the no-auth describe path', () => {
    const FREE_VISION = 'gemma/free-vision:free';

    beforeEach(() => {
      vi.useFakeTimers();
      mockCreateChatModel.mockClear();
      systemSettingMock.mockImplementation(key => {
        if (key === 'fallbackVisionModel') {
          return SYSTEM_SETTINGS_FALLBACKS.fallbackVisionModel;
        }
        if (key === 'fallbackVisionModelFree') {
          return FREE_VISION;
        }
        return undefined;
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('a STICKER with no visionAuth reaches createChatModel with botPays true', async () => {
      const sticker: AttachmentMetadata = {
        id: '111222333444555666',
        url: 'https://cdn.discordapp.com/stickers/111222333444555666.png',
        name: 'partyblob',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        isSticker: true,
      };

      const promise = processAttachments([sticker], mockPersonality, {
        isGuestMode: false,
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(mockCreateChatModel).toHaveBeenCalled();
      expect(mockCreateChatModel.mock.calls[0][0]).toEqual(
        expect.objectContaining({ botPays: true })
      );
    });

    it('a USER image never reaches createChatModel marked botPays', async () => {
      const userImage: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/photo.png',
        name: 'photo.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 1024,
      };

      const promise = processAttachments([userImage], mockPersonality, {
        isGuestMode: false,
        userApiKey: 'user-test-key-12345',
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(mockCreateChatModel).toHaveBeenCalled();
      for (const call of mockCreateChatModel.mock.calls) {
        expect((call[0] as { botPays?: true }).botPays).toBeUndefined();
      }
    });

    it('a GUEST user image on the no-auth path resolves to the free vision model, never a paid one, and is not marked', async () => {
      // AuthStep's error-recovery guest auth reaches this path with isGuestMode
      // true and no key. selectVisionModel must free-force the paid configured model.
      const paidVisionPersonality: LoadedPersonality = {
        ...mockPersonality,
        visionModel: 'paid/vision-model',
      };
      const userImage: AttachmentMetadata = {
        url: 'https://cdn.discordapp.com/photo.png',
        name: 'photo.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 1024,
      };

      const promise = processAttachments([userImage], paidVisionPersonality, {
        isGuestMode: true,
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(mockCreateChatModel).toHaveBeenCalled();
      const args = mockCreateChatModel.mock.calls[0][0] as {
        modelName?: string;
        botPays?: true;
      };
      expect(args.modelName).toBe(FREE_VISION);
      expect(args.botPays).toBeUndefined();
    });
  });
});
