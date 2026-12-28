/**
 * Real-chain seam test: an image reaching a character through history, the
 * inline current message, or a quoted message is retried down the vision
 * fallback chain when the first model fails.
 *
 * Runs the real chain for each site:
 *   - real enrichRagHistory (history)
 *   - real ConversationInputProcessor.processInputs (inline current image)
 *   - real ReferencedMessageFormatter -> real processAttachmentsParallel (quote)
 * each -> real processAttachments -> real describeImageWithFallback -> real
 * describeImage.
 *
 * Faked at the external boundaries only: the model client, redis (in-process
 * stateful double), the image download, and the key resolver. The
 * persona-lookup database is stubbed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider, ZAI_FREE_TIER_MODEL } from '@tzurot/common-types/constants/ai';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { generateFromInvokeMock } from '@tzurot/test-utils/invokeMockChatModel';
import { buildRagVisionAuth, enrichRagHistory } from './ragVisionAuth.js';
import { ConversationInputProcessor } from '../ConversationInputProcessor.js';
import { ReferencedMessageFormatter } from '../ReferencedMessageFormatter.js';
import type { PromptBuilder } from '../PromptBuilder.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

const boundary = vi.hoisted(() => ({
  createChatModel: vi.fn(),
  quotaTryConsume: vi.fn(),
  admit: vi.fn(),
  zaiSystemKey: undefined as string | undefined,
  descriptions: new Map<string, { description: string; model: string }>(),
  failures: new Map<string, { category: string; cachedAt: string }>(),
}));

vi.mock('../ModelFactory.js', () => ({
  createChatModel: (...args: unknown[]) => boundary.createChatModel(...args),
}));

vi.mock('../../redis.js', () => {
  interface Key {
    attachmentId?: string;
    url: string;
    model?: string;
  }
  const attachmentKey = (key: Key): string => key.attachmentId ?? key.url;
  const failureKey = (key: Key): string => `${key.model ?? ''}|${attachmentKey(key)}`;
  return {
    checkModelVisionSupport: vi.fn().mockResolvedValue(true),
    zaiFreeTierFailureReactor: vi.fn().mockResolvedValue(undefined),
    visionFallbackQuota: {
      tryConsume: (...args: unknown[]) => boundary.quotaTryConsume(...args),
    },
    zaiFreeTierAdmission: {
      admit: (...args: unknown[]) => boundary.admit(...args),
      systemKey: () => boundary.zaiSystemKey,
      isEnabled: () => boundary.zaiSystemKey !== undefined,
    },
    visionDescriptionCache: {
      get: async (key: Key) => boundary.descriptions.get(attachmentKey(key))?.description ?? null,
      getCanonical: async (key: Key) => boundary.descriptions.get(attachmentKey(key)) ?? null,
      store: async (key: Key, description: string) => {
        boundary.descriptions.set(attachmentKey(key), { description, model: key.model ?? '' });
      },
      getFailure: async (key: Key) => boundary.failures.get(failureKey(key)) ?? null,
      storeFailure: async (entry: Key & { category: string }) => {
        boundary.failures.set(failureKey(entry), {
          category: entry.category,
          cachedAt: new Date().toISOString(),
        });
      },
      tryAcquireInflight: async () => true,
      isInflight: async () => false,
      releaseInflight: async () => undefined,
    },
  };
});

vi.mock('../../utils/imageToDataUrl.js', () => ({
  downloadImageToDataUrl: vi
    .fn()
    .mockResolvedValue({ dataUrl: 'data:image/png;base64,ZmFrZQ==', bytes: 4 }),
}));

vi.mock('../reference/BatchResolvers.js', () => ({
  batchResolveByDiscordIds: vi.fn().mockResolvedValue(new Map()),
}));

const PRIMARY = 'google/gemma-4-31b-it';
/** A coding-plan model: reachable only on the user's own z.ai plan. */
const OWN_PLAN_FALLBACK = 'glm-4.6v';
const SECOND_FALLBACK = 'qwen/qwen3-vl-32b-instruct';

const PERSONALITY = {
  id: 'p1',
  name: 'Bot',
  displayName: 'Bot',
  slug: 'bot',
  systemPrompt: 'You are Bot.',
  model: 'glm-5.1',
  provider: 'zai-coding',
  visionModel: PRIMARY,
  visionFallbackModels: [OWN_PLAN_FALLBACK, SECOND_FALLBACK],
} as unknown as LoadedPersonality;

function image(name: string, extra: Partial<AttachmentMetadata> = {}): AttachmentMetadata {
  return {
    id: `id-${name}`,
    url: `https://cdn.discordapp.com/attachments/1/2/${name}`,
    name,
    contentType: CONTENT_TYPES.IMAGE_PNG,
    size: 1024,
    ...extra,
  };
}

/** A paid user holding their own OpenRouter and z.ai keys. */
function walletResolver() {
  return {
    tryResolveUserKey: vi.fn(
      async (_userId: string, provider: AIProvider): Promise<string | null> =>
        provider === AIProvider.OpenRouter ? 'user-or-key' : 'user-zai-key'
    ),
    resolveApiKey: vi.fn().mockResolvedValue({
      apiKey: 'system-key',
      source: 'system',
      provider: AIProvider.OpenRouter,
      isGuestMode: true,
    }),
    resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
  };
}

function authFor(
  resolver: ReturnType<typeof walletResolver>,
  overrides: { userId?: string; isGuestMode?: boolean } = {}
) {
  return buildRagVisionAuth({
    personality: PERSONALITY,
    userId: overrides.userId ?? 'user-1',
    isGuestMode: overrides.isGuestMode ?? false,
    mainApiKey: 'main-zai-key',
    mainProvider: AIProvider.ZaiCoding,
    requestId: 'req-seam',
    apiKeyResolver: resolver as unknown as ApiKeyResolver,
  });
}

/** Model + key of every provider call, in order. */
function providerCalls(): [unknown, unknown][] {
  return boundary.createChatModel.mock.calls.map(call => {
    const arg = call[0] as { modelName: string; apiKey: string };
    return [arg.modelName, arg.apiKey];
  });
}

/** Every listed model answers 503; every other model describes the image. */
function modelsDown(...down: string[]): void {
  boundary.createChatModel.mockImplementation(({ modelName }: { modelName: string }) => ({
    model: {
      generate: generateFromInvokeMock(
        vi.fn(async () => {
          if (down.includes(modelName)) {
            throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
          }
          return { content: `A fox, as seen by ${modelName}` };
        })
      ),
    },
    modelName,
  }));
}

function historyContext(...attachments: AttachmentMetadata[]): ConversationContext {
  return {
    userId: 'user-1',
    rawConversationHistory: [
      {
        id: 'hist-1',
        role: 'user',
        content: 'earlier',
        messageMetadata: {
          referencedMessages: [
            {
              discordMessageId: 'linked-1',
              authorUsername: 'bob',
              authorDisplayName: 'Bob',
              content: 'linked',
              embeds: '',
              timestamp: '2026-01-01T00:00:00.000Z',
              locationContext: '',
              attachments,
            },
          ],
        },
      },
    ],
  } as unknown as ConversationContext;
}

function quoteContext(attachment: AttachmentMetadata): ConversationContext {
  const reference = {
    referenceNumber: 1,
    discordMessageId: 'quoted-1',
    discordUserId: 'user-2',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    content: 'look',
    embeds: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    locationContext: '',
    attachments: [attachment],
  } as ReferencedMessage;
  return {
    userId: 'user-1',
    referencedMessages: [reference],
  } as unknown as ConversationContext;
}

function processInputs(
  context: ConversationContext,
  visionAuth: ReturnType<typeof authFor>
): ReturnType<ConversationInputProcessor['processInputs']> {
  const promptBuilder = {
    formatUserMessage: vi.fn().mockReturnValue('look at this'),
    buildSearchQuery: vi.fn().mockReturnValue('look at this'),
  } as unknown as PromptBuilder;
  const processor = new ConversationInputProcessor(
    promptBuilder,
    new ReferencedMessageFormatter({} as unknown as PrismaClient)
  );
  return processor.processInputs(PERSONALITY, 'look', context, {
    isGuestMode: false,
    userApiKey: 'main-zai-key',
    visionAuth,
    realMessagesEnabled: false,
  });
}

async function enrichHistory(
  context: ConversationContext,
  visionAuth: ReturnType<typeof authFor>,
  isGuestMode = false
): Promise<void> {
  await enrichRagHistory({
    prisma: {} as unknown as PrismaClient,
    context,
    personality: PERSONALITY,
    visionAuth,
    isGuestMode,
    userApiKey: 'main-zai-key',
  });
}

function historyDescriptions(context: ConversationContext): unknown {
  return context.rawConversationHistory?.[0]?.messageMetadata?.referencedMessages?.[0]
    ?.attachmentEnrichment;
}

describe('RAG vision fallback real-chain seam', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    boundary.descriptions.clear();
    boundary.failures.clear();
    boundary.quotaTryConsume.mockResolvedValue(true);
    boundary.admit.mockResolvedValue({ admitted: false, reason: 'disabled' });
    boundary.zaiSystemKey = undefined;
    modelsDown(PRIMARY);
  });

  it('history image: falls back after a 503, off the own plan', async () => {
    const context = historyContext(image('history.png'));

    await enrichHistory(context, authFor(walletResolver()));

    expect(providerCalls()).toEqual([
      [PRIMARY, 'user-or-key'],
      [SECOND_FALLBACK, 'user-or-key'],
    ]);
    expect(historyDescriptions(context)).toEqual([
      expect.objectContaining({ description: `A fox, as seen by ${SECOND_FALLBACK}` }),
    ]);
  });

  it('inline current image: falls back after a 503, and may use the own plan', async () => {
    const context = {
      userId: 'user-1',
      attachments: [image('inline.png')],
    } as unknown as ConversationContext;

    const inputs = await processInputs(context, authFor(walletResolver()));

    expect(providerCalls()).toEqual([
      [PRIMARY, 'user-or-key'],
      [OWN_PLAN_FALLBACK, 'user-zai-key'],
    ]);
    expect(inputs.processedAttachments.map(a => a.description)).toEqual([
      `A fox, as seen by ${OWN_PLAN_FALLBACK}`,
    ]);
  });

  it('quoted image: falls back after a 503, off the own plan', async () => {
    const inputs = await processInputs(
      quoteContext(image('quoted.png')),
      authFor(walletResolver())
    );

    expect(providerCalls()).toEqual([
      [PRIMARY, 'user-or-key'],
      [SECOND_FALLBACK, 'user-or-key'],
    ]);
    expect(inputs.referencedMessagesDescriptions).toContain(`A fox, as seen by ${SECOND_FALLBACK}`);
    expect(inputs.referencedMessagesDescriptions).not.toContain('status="undescribed"');
  });

  it('quoted sticker: the bot pays, on the operator model, without touching the user key or quota', async () => {
    const resolver = walletResolver();

    const inputs = await processInputs(
      quoteContext(image('sticker.png', { isSticker: true })),
      authFor(resolver)
    );

    const operatorModel = getSystemSetting('fallbackVisionModel');
    expect(providerCalls()).toEqual([[operatorModel, 'system-key']]);
    expect(resolver.tryResolveUserKey).not.toHaveBeenCalled();
    expect(boundary.quotaTryConsume).not.toHaveBeenCalled();
    expect(inputs.referencedMessagesDescriptions).toContain(`A fox, as seen by ${operatorModel}`);
  });

  it('quoted image with every tier failing renders undescribed', async () => {
    // 401 on a user's own key is permanent, so no outer retry delays the case.
    boundary.createChatModel.mockImplementation(({ modelName }: { modelName: string }) => ({
      model: {
        generate: generateFromInvokeMock(
          vi.fn(async () => {
            throw Object.assign(new Error('401 Unauthorized'), { status: 401 });
          })
        ),
      },
      modelName,
    }));

    const inputs = await processInputs(
      quoteContext(image('quoted.png')),
      authFor(walletResolver())
    );

    expect(providerCalls().length).toBeGreaterThan(1);
    expect(inputs.referencedMessagesDescriptions).toContain('status="undescribed"');
  });

  it('guest with two history images: every admission call carries the same user and request', async () => {
    const context = historyContext(image('one.png'), image('two.png'));
    const resolver = walletResolver();
    resolver.tryResolveUserKey.mockResolvedValue(null);
    modelsDown();

    await enrichHistory(context, authFor(resolver, { userId: 'guest-1', isGuestMode: true }), true);

    expect(boundary.admit.mock.calls).toEqual([
      ['guest-1', 'req-seam'],
      ['guest-1', 'req-seam'],
    ]);
    expect(historyDescriptions(context)).toHaveLength(2);
  });

  it('admitted guest history image: described by the piggyback model on the z.ai system key, with no quota charged', async () => {
    const context = historyContext(image('guest.png'));
    const resolver = walletResolver();
    resolver.tryResolveUserKey.mockResolvedValue(null);
    boundary.admit.mockResolvedValue({ admitted: true });
    boundary.zaiSystemKey = 'zai-system-key';

    await enrichHistory(context, authFor(resolver, { userId: 'guest-1', isGuestMode: true }), true);

    expect(providerCalls()).toEqual([[ZAI_FREE_TIER_MODEL, 'zai-system-key']]);
    expect(boundary.admit.mock.calls).toEqual([['guest-1', 'req-seam']]);
    expect(boundary.quotaTryConsume).not.toHaveBeenCalled();
    expect(historyDescriptions(context)).toEqual([
      expect.objectContaining({ description: `A fox, as seen by ${ZAI_FREE_TIER_MODEL}` }),
    ]);
  });
});
