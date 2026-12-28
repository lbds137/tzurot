/**
 * Real-chain seam test for RAG vision auth fail-fast and error isolation.
 *
 * Runs the REAL chain end-to-end:
 *   buildRagVisionAuth -> enrichRagHistory (real enrichConversationHistory)
 *   + ConversationInputProcessor -> real processAttachments
 *   + ConversationInputProcessor -> real ReferencedMessageFormatter -> real AttachmentProcessor
 * each -> real describeImageWithFallback -> real resolveVisionAuth -> real describeImage
 *
 * External boundaries mocked: `createChatModel`, `redis`, `downloadImageToDataUrl`,
 * `AudioProcessor`, and the `apiKeyResolver`. Internal test-isolation mocks:
 * `../reference/BatchResolvers.js` (avoids Prisma persona lookups) and
 * `@tzurot/common-types/utils/dateFormatting` (pins deterministic prompt timestamps).
 *
 * Verifies that when no tier can get a key (`VisionFallbackQuota` daily cap
 * exhausted, no system fallback key) or the key lookup throws, NO RAG vision call
 * site leaks a main-provider key cross-provider or reaches `createChatModel` (which
 * would otherwise take `config.OPENROUTER_API_KEY` for a free model and bypass quota).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { AttachmentType, CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { generateFromInvokeMock } from '@tzurot/test-utils/invokeMockChatModel';
import { buildRagVisionAuth, enrichRagHistory } from './ragVisionAuth.js';
import { visionAuthFailFastDescription } from './visionAuthResolver.js';
import { ConversationInputProcessor } from '../ConversationInputProcessor.js';
import { ReferencedMessageFormatter } from '../ReferencedMessageFormatter.js';
import type { PromptBuilder } from '../PromptBuilder.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

const {
  mockCreateChatModel,
  mockModelInvoke,
  mockQuotaTryConsume,
  mockCheckModelVisionSupport,
  mockTranscribeAudio,
  mockFetchAudioBuffer,
  mockVisionCacheGetCanonical,
  mockVisionCacheGet,
  mockVisionCacheStoreFailure,
  mockAdmit,
} = vi.hoisted(() => ({
  mockAdmit: vi.fn(),
  mockCreateChatModel: vi.fn(),
  mockModelInvoke: vi.fn(),
  mockQuotaTryConsume: vi.fn(),
  mockCheckModelVisionSupport: vi.fn(),
  mockTranscribeAudio: vi.fn(),
  mockFetchAudioBuffer: vi.fn(),
  mockVisionCacheGetCanonical: vi.fn(),
  mockVisionCacheGet: vi.fn(),
  mockVisionCacheStoreFailure: vi.fn(),
}));

vi.mock('../ModelFactory.js', () => ({
  createChatModel: (...args: unknown[]) => mockCreateChatModel(...args),
}));

vi.mock('../../redis.js', () => ({
  checkModelVisionSupport: (...args: unknown[]) => mockCheckModelVisionSupport(...args),
  visionFallbackQuota: {
    tryConsume: (...args: unknown[]) => mockQuotaTryConsume(...args),
  },
  zaiFreeTierFailureReactor: vi.fn().mockResolvedValue(undefined),
  zaiFreeTierAdmission: {
    admit: (...args: unknown[]) => mockAdmit(...args),
    systemKey: vi.fn().mockReturnValue(undefined),
    isEnabled: vi.fn().mockReturnValue(false),
  },
  visionDescriptionCache: {
    getCanonical: (...args: unknown[]) => mockVisionCacheGetCanonical(...args),
    get: (...args: unknown[]) => mockVisionCacheGet(...args),
    store: vi.fn().mockResolvedValue(undefined),
    getFailure: vi.fn().mockResolvedValue(null),
    storeFailure: (...args: unknown[]) => mockVisionCacheStoreFailure(...args),
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../utils/imageToDataUrl.js', () => ({
  downloadImageToDataUrl: vi
    .fn()
    .mockResolvedValue({ dataUrl: 'data:image/png;base64,ZmFrZQ==', bytes: 4 }),
}));

vi.mock('./AudioProcessor.js', () => ({
  transcribeAudio: (...args: unknown[]) => mockTranscribeAudio(...args),
  fetchAudioBuffer: (...args: unknown[]) => mockFetchAudioBuffer(...args),
}));

vi.mock('../reference/BatchResolvers.js', () => ({
  batchResolveByDiscordIds: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('@tzurot/common-types/utils/dateFormatting', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/dateFormatting')>(
    '@tzurot/common-types/utils/dateFormatting'
  );
  return {
    ...actual,
    formatPromptTimestamp: vi.fn().mockReturnValue('2026-01-01 (Thu) 00:00'),
  };
});

const PERSONALITY = {
  id: 'p1',
  name: 'Bot',
  displayName: 'Bot',
  slug: 'bot',
  systemPrompt: 'You are Bot.',
  model: 'glm-5.1',
  provider: 'zai-coding',
  visionModel: 'google/gemma-4-31b-it',
} as unknown as LoadedPersonality;

const LINKED_IMAGE_ATT: AttachmentMetadata = {
  id: '123456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/history-cat.png',
  name: 'history-cat.png',
  contentType: CONTENT_TYPES.IMAGE_PNG,
  size: 1024,
};

const INLINE_IMAGE_ATT: AttachmentMetadata = {
  id: '223456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/photo.png',
  name: 'photo.png',
  contentType: CONTENT_TYPES.IMAGE_PNG,
  size: 2048,
};

const INLINE_AUDIO_ATT: AttachmentMetadata = {
  id: '323456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg',
  name: 'voice.ogg',
  contentType: CONTENT_TYPES.AUDIO_OGG,
  size: 4096,
  isVoiceMessage: true,
  duration: 3.5,
};

const INLINE_FILE_ATT: AttachmentMetadata = {
  id: '423456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/notes.pdf',
  name: 'notes.pdf',
  contentType: 'application/pdf',
  size: 8192,
};

const REF_UNPREPROCESSED_IMAGE: AttachmentMetadata = {
  id: '523456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/ref-unprocessed.png',
  name: 'ref-unprocessed.png',
  contentType: CONTENT_TYPES.IMAGE_PNG,
  size: 1024,
};

const REF_PREPROCESSED_IMAGE: AttachmentMetadata = {
  id: '623456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/ref-pre.png',
  name: 'ref-pre.png',
  contentType: CONTENT_TYPES.IMAGE_PNG,
  size: 1024,
};

const REF_VOICE_ATT: AttachmentMetadata = {
  id: '723456789012345678',
  url: 'https://cdn.discordapp.com/attachments/1/2/ref-voice.ogg',
  name: 'ref-voice.ogg',
  contentType: CONTENT_TYPES.AUDIO_OGG,
  size: 2048,
  isVoiceMessage: true,
  duration: 2.0,
};

function createPromptBuilderStub(): PromptBuilder {
  return {
    formatUserMessage: vi.fn().mockReturnValue('check these attachments'),
    buildSearchQuery: vi.fn().mockReturnValue('check these attachments with enough context words'),
  } as unknown as PromptBuilder;
}

function createFullRagContext(): ConversationContext {
  const ref: ReferencedMessage = {
    referenceNumber: 1,
    discordMessageId: 'ref-msg-1',
    discordUserId: 'user-2',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    content: 'look at this quote',
    embeds: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    locationContext: '',
    attachments: [REF_UNPREPROCESSED_IMAGE, REF_PREPROCESSED_IMAGE, REF_VOICE_ATT],
  };

  return {
    userId: 'user-1',
    requestId: 'req-seam-1',
    attachments: [INLINE_IMAGE_ATT, INLINE_AUDIO_ATT, INLINE_FILE_ATT],
    referencedMessages: [ref],
    preprocessedReferenceAttachments: {
      1: [
        {
          type: AttachmentType.Image,
          description: 'Preprocessed sunset over mountains',
          originalUrl: REF_PREPROCESSED_IMAGE.url,
          metadata: REF_PREPROCESSED_IMAGE,
        },
      ],
    },
    preprocessedExtendedContextAttachments: [
      {
        type: AttachmentType.Image,
        description: 'Extended context coffee mug',
        originalUrl: 'https://cdn.discordapp.com/attachments/1/2/mug.png',
        metadata: {
          url: 'https://cdn.discordapp.com/attachments/1/2/mug.png',
          name: 'mug.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          sourceDiscordMessageId: 'hist-msg-1',
        },
      },
    ],
    rawConversationHistory: [
      {
        id: 'hist-msg-1',
        role: 'user',
        content: 'earlier message with linked image',
        messageMetadata: {
          referencedMessages: [
            {
              discordMessageId: 'linked-ref-1',
              authorUsername: 'bob',
              authorDisplayName: 'Bob',
              content: 'linked img',
              embeds: '',
              timestamp: '2026-01-01T00:00:00.000Z',
              locationContext: '',
              attachments: [LINKED_IMAGE_ATT],
            },
          ],
        },
      },
    ],
  } as unknown as ConversationContext;
}

describe('RAG vision auth fail-fast real-chain seam (all 3 RAG vision sites)', () => {
  let inputProcessor: ConversationInputProcessor;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckModelVisionSupport.mockResolvedValue(true);
    mockVisionCacheGetCanonical.mockResolvedValue(null);
    mockVisionCacheGet.mockResolvedValue(null);
    mockVisionCacheStoreFailure.mockResolvedValue(undefined);
    mockAdmit.mockResolvedValue({ admitted: false, reason: 'disabled' });
    mockModelInvoke.mockResolvedValue({ content: 'A detailed image description' });
    mockCreateChatModel.mockReturnValue({
      model: { generate: generateFromInvokeMock(mockModelInvoke) },
      modelName: 'test-model',
    });
    mockTranscribeAudio.mockResolvedValue({
      text: 'hello from voice',
      actualProvider: 'voice-engine',
    });
    mockFetchAudioBuffer.mockRejectedValue(new Error('no network in seam test'));

    const formatter = new ReferencedMessageFormatter({} as unknown as PrismaClient);
    inputProcessor = new ConversationInputProcessor(createPromptBuilderStub(), formatter);
  });

  it('Scenario A: daily VisionFallbackQuota exhausted -> zero createChatModel calls across all 3 RAG sites', async () => {
    mockQuotaTryConsume.mockResolvedValue(false);
    const apiKeyResolver = {
      tryResolveUserKey: vi.fn().mockResolvedValue(null),
      resolveApiKey: vi.fn().mockResolvedValue({
        apiKey: 'sys-openrouter-key',
        source: 'system',
        isGuestMode: false,
      }),
      resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
    } as unknown as ApiKeyResolver;

    const visionAuth = buildRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'user-zai-byok-secret',
      mainProvider: AIProvider.ZaiCoding,
      requestId: 'req-quota-exhausted',
      apiKeyResolver,
    });

    // Building the bundle spends nothing: quota is charged per image, in the walk.
    expect(mockQuotaTryConsume).not.toHaveBeenCalled();

    const context = createFullRagContext();
    await enrichRagHistory({
      prisma: {} as unknown as PrismaClient,
      context,
      personality: PERSONALITY,
      visionAuth,
      isGuestMode: false,
    });

    const inputs = await inputProcessor.processInputs(
      PERSONALITY,
      'check these attachments',
      context,
      {
        isGuestMode: false,
        userApiKey: 'user-zai-byok-secret',
        visionAuth,
        realMessagesEnabled: false,
      }
    );

    // Zero cross-provider key exposure AND zero system OpenRouter call across all 3 RAG sites
    expect(mockCreateChatModel).not.toHaveBeenCalled();
    expect(mockVisionCacheStoreFailure).not.toHaveBeenCalled();
    // One charge attempt per image the walk had to key: history, inline, quoted.
    expect(mockQuotaTryConsume.mock.calls).toEqual([['user-1'], ['user-1'], ['user-1']]);

    // Site 1 (history enrichment): extended-context preprocessed descriptions still inject
    expect(context.rawConversationHistory?.[0]?.messageMetadata?.imageDescriptions).toEqual([
      expect.objectContaining({
        filename: 'mug.png',
        description: 'Extended context coffee mug',
      }),
    ]);

    // Site 2 (inline fallback): image gets fail-fast placeholder; audio + file still process
    const inlineImage = inputs.processedAttachments.find(a => a.type === AttachmentType.Image);
    const inlineAudio = inputs.processedAttachments.find(a => a.type === AttachmentType.Audio);
    const inlineFile = inputs.processedAttachments.find(a => a.type === AttachmentType.File);
    expect(inlineImage?.description).toBe(visionAuthFailFastDescription('photo.png'));
    expect(inlineImage?.attribution).toBeNull();
    expect(inlineAudio?.description).toBe('hello from voice');
    expect(inlineFile?.description).toContain('application/pdf');

    // Site 3 (referenced messages): un-preprocessed image renders undescribed; preprocessed image & voice still render
    expect(inputs.referencedMessagesDescriptions).toContain('status="undescribed"');
    expect(inputs.referencedMessagesDescriptions).toContain('Preprocessed sunset over mountains');
    expect(inputs.referencedMessagesDescriptions).toContain('hello from voice');
    expect(mockTranscribeAudio).toHaveBeenCalledTimes(2);
  });

  it('Scenario B: piggyback guest with no system OpenRouter key -> the owner z.ai key never leaks to createChatModel', async () => {
    const apiKeyResolver = {
      tryResolveUserKey: vi.fn().mockResolvedValue(null),
      resolveApiKey: vi.fn().mockRejectedValue(new Error('No OPENROUTER_API_KEY configured')),
      resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
    } as unknown as ApiKeyResolver;

    const visionAuth = buildRagVisionAuth({
      personality: PERSONALITY,
      userId: 'guest-1',
      isGuestMode: true,
      mainApiKey: 'owner-zai-coding-plan-secret',
      mainProvider: AIProvider.ZaiCoding,
      requestId: 'req-guest-1',
      apiKeyResolver,
    });

    const context = createFullRagContext();
    await enrichRagHistory({
      prisma: {} as unknown as PrismaClient,
      context,
      personality: PERSONALITY,
      visionAuth,
      isGuestMode: true,
    });

    const inputs = await inputProcessor.processInputs(
      PERSONALITY,
      'check these attachments',
      context,
      {
        isGuestMode: true,
        userApiKey: 'owner-zai-coding-plan-secret',
        visionAuth,
        realMessagesEnabled: false,
      }
    );

    expect(mockCreateChatModel).not.toHaveBeenCalled();
    expect(
      inputs.processedAttachments.find(a => a.type === AttachmentType.Image)?.description
    ).toBe(visionAuthFailFastDescription('photo.png'));
    expect(inputs.referencedMessagesDescriptions).toContain('status="undescribed"');
    // All three images asked for piggyback admission under the one request anchor.
    expect(mockAdmit.mock.calls).toEqual([
      ['guest-1', 'req-guest-1'],
      ['guest-1', 'req-guest-1'],
      ['guest-1', 'req-guest-1'],
    ]);
  });

  it('Scenario C: unexpected throw from auth resolution -> zero createChatModel calls', async () => {
    // Trigger a genuine throw out of resolveVisionAuth (same-provider fast path calls
    // resolveProviderRoutingOptOut outside its internal try/catch).
    const sameProviderPersonality = {
      ...PERSONALITY,
      visionModel: 'glm-4.6v',
    } as unknown as LoadedPersonality;
    const apiKeyResolver = {
      tryResolveUserKey: vi.fn().mockResolvedValue(null),
      resolveApiKey: vi.fn(),
      resolveProviderRoutingOptOut: vi.fn().mockRejectedValue(new Error('db pool exhausted')),
    } as unknown as ApiKeyResolver;

    const visionAuth = buildRagVisionAuth({
      personality: sameProviderPersonality,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'user-zai-byok-secret',
      mainProvider: AIProvider.ZaiCoding,
      apiKeyResolver,
    });

    const context = createFullRagContext();
    await enrichRagHistory({
      prisma: {} as unknown as PrismaClient,
      context,
      personality: sameProviderPersonality,
      visionAuth,
      isGuestMode: false,
    });

    const inputs = await inputProcessor.processInputs(
      sameProviderPersonality,
      'check these attachments',
      context,
      {
        isGuestMode: false,
        userApiKey: 'user-zai-byok-secret',
        visionAuth,
        realMessagesEnabled: false,
      }
    );

    expect(mockCreateChatModel).not.toHaveBeenCalled();
    // Each of the three images reached the throwing lookup and degraded on its own.
    expect(apiKeyResolver.resolveProviderRoutingOptOut).toHaveBeenCalledTimes(3);
    expect(
      inputs.processedAttachments.find(a => a.type === AttachmentType.Image)?.description
    ).toContain('photo.png');
    expect(inputs.referencedMessagesDescriptions).toContain('status="undescribed"');
  });

  it('Scenario D: primed positive cache still serves all 3 RAG vision sites when quota is exhausted (0 model calls, 0 negative-cache writes)', async () => {
    const cachedDescription = 'A warm cached gallery photo of a sleeping fox';
    const cachedModel = 'google/gemma-4-31b-it';
    mockQuotaTryConsume.mockResolvedValue(false);
    mockVisionCacheGetCanonical.mockResolvedValue({
      description: cachedDescription,
      model: cachedModel,
    });
    mockVisionCacheGet.mockResolvedValue(cachedDescription);

    const apiKeyResolver = {
      tryResolveUserKey: vi.fn().mockResolvedValue(null),
      resolveApiKey: vi.fn().mockResolvedValue({
        apiKey: 'sys-openrouter-key',
        source: 'system',
        isGuestMode: false,
      }),
      resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
    } as unknown as ApiKeyResolver;

    const visionAuth = buildRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'user-zai-byok-secret',
      mainProvider: AIProvider.ZaiCoding,
      requestId: 'req-quota-cached',
      apiKeyResolver,
    });

    const context = createFullRagContext();
    await enrichRagHistory({
      prisma: {} as unknown as PrismaClient,
      context,
      personality: PERSONALITY,
      visionAuth,
      isGuestMode: false,
    });

    const inputs = await inputProcessor.processInputs(
      PERSONALITY,
      'check these attachments',
      context,
      {
        isGuestMode: false,
        userApiKey: 'user-zai-byok-secret',
        visionAuth,
        realMessagesEnabled: false,
      }
    );

    expect(mockCreateChatModel).not.toHaveBeenCalled();
    expect(mockVisionCacheStoreFailure).not.toHaveBeenCalled();
    // A served cache entry is returned before any key or quota is looked at.
    expect(mockQuotaTryConsume).not.toHaveBeenCalled();

    // Site 1 (history hydration via visionDescriptionCache.get)
    expect(
      context.rawConversationHistory?.[0]?.messageMetadata?.referencedMessages?.[0]
        ?.attachmentEnrichment
    ).toEqual([
      {
        url: LINKED_IMAGE_ATT.url,
        kind: 'image',
        description: cachedDescription,
      },
    ]);

    // Site 2 (inline trigger image via MultimodalProcessor canonical cache hit)
    const inlineImage = inputs.processedAttachments.find(a => a.type === AttachmentType.Image);
    expect(inlineImage).toEqual({
      type: AttachmentType.Image,
      description: cachedDescription,
      originalUrl: INLINE_IMAGE_ATT.url,
      metadata: INLINE_IMAGE_ATT,
      attribution: { model: cachedModel, fromCache: true },
    });

    // Site 3 (referenced un-preprocessed image via AttachmentProcessor canonical cache hit)
    expect(inputs.referencedMessagesDescriptions).toContain(cachedDescription);
    expect(inputs.referencedMessagesDescriptions).not.toContain('status="undescribed"');
  });
});
