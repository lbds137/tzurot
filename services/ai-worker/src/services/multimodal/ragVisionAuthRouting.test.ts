/**
 * Wiring test for the RAG history-image vision path: `buildRagVisionAuth` →
 * `enrichRagHistory` → real `processAttachments` → real
 * `describeImageWithFallback` → real `describeImage`, mocking only the external
 * boundary (`createChatModel`, redis, the image download, the key resolver).
 * Asserts what crosses the `createChatModel` seam, so a dropped opt-out (or a
 * wrongly honored one) is caught.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { generateFromInvokeMock } from '@tzurot/test-utils/invokeMockChatModel';
import { buildRagVisionAuth, enrichRagHistory } from './ragVisionAuth.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

const { mockCreateChatModel, mockModelInvoke, mockQuotaTryConsume } = vi.hoisted(() => ({
  mockCreateChatModel: vi.fn(),
  mockModelInvoke: vi.fn(),
  mockQuotaTryConsume: vi.fn(),
}));

vi.mock('../ModelFactory.js', () => ({
  createChatModel: (...args: unknown[]) => mockCreateChatModel(...args),
}));

vi.mock('../../redis.js', () => ({
  checkModelVisionSupport: vi.fn().mockResolvedValue(true),
  zaiFreeTierFailureReactor: vi.fn().mockResolvedValue(undefined),
  visionFallbackQuota: {
    tryConsume: (...args: unknown[]) => mockQuotaTryConsume(...args),
  },
  zaiFreeTierAdmission: {
    admit: vi.fn().mockResolvedValue({ admitted: false, reason: 'disabled' }),
    systemKey: vi.fn().mockReturnValue(undefined),
    isEnabled: vi.fn().mockReturnValue(false),
  },
  visionDescriptionCache: {
    getCanonical: vi.fn().mockResolvedValue(null),
    get: vi.fn().mockResolvedValue(null),
    store: vi.fn().mockResolvedValue(undefined),
    getFailure: vi.fn().mockResolvedValue(null),
    storeFailure: vi.fn().mockResolvedValue(undefined),
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../utils/imageToDataUrl.js', () => ({
  downloadImageToDataUrl: vi
    .fn()
    .mockResolvedValue({ dataUrl: 'data:image/jpeg;base64,ZmFrZQ==', bytes: 4 }),
}));

const PERSONALITY = {
  id: 'p1',
  name: 'Bot',
  displayName: 'Bot',
  slug: 'bot',
  systemPrompt: 'x',
  model: 'z-ai/glm-5.2',
  provider: 'openrouter',
  visionModel: 'google/gemma-4-31b-it',
} as unknown as LoadedPersonality;

function historyWithLinkedImage(): ConversationContext {
  return {
    userId: 'user-1',
    rawConversationHistory: [
      {
        role: 'user',
        content: 'look at this',
        messageMetadata: {
          referencedMessages: [
            {
              discordMessageId: 'ref-1',
              authorUsername: 'a',
              authorDisplayName: 'A',
              content: 'img',
              embeds: '',
              timestamp: '2026-01-01T00:00:00.000Z',
              locationContext: 'x',
              attachments: [
                {
                  id: '123456789012345678',
                  url: 'https://cdn.discordapp.com/attachments/1/2/cat.png',
                  name: 'cat.png',
                  contentType: 'image/png',
                  size: 10,
                },
              ],
            },
          ],
        },
      },
    ],
  } as unknown as ConversationContext;
}

/** A wallet whose vision key is the user's own, or (no user key) the system's. */
function resolverFor(source: 'user' | 'system', optOut: boolean): ApiKeyResolver {
  return {
    tryResolveUserKey: vi.fn(async (_userId: string, provider: AIProvider) =>
      source === 'user' && provider === AIProvider.OpenRouter ? 'vision-key' : null
    ),
    resolveApiKey: vi.fn().mockResolvedValue({
      apiKey: 'vision-key',
      source: 'system',
      provider: AIProvider.OpenRouter,
      isGuestMode: false,
    }),
    resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(optOut),
  } as unknown as ApiKeyResolver;
}

async function runHistoryEnrichment(apiKeyResolver: ApiKeyResolver): Promise<void> {
  const visionAuth = buildRagVisionAuth({
    personality: PERSONALITY,
    userId: 'user-1',
    isGuestMode: false,
    mainApiKey: 'user-zai-byok-secret',
    mainProvider: AIProvider.ZaiCoding,
    apiKeyResolver,
  });
  await enrichRagHistory({
    prisma: {} as unknown as PrismaClient,
    context: historyWithLinkedImage(),
    personality: PERSONALITY,
    visionAuth,
    isGuestMode: false,
  });
}

describe('enrichRagHistory provider-routing opt-out (seam: createChatModel)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuotaTryConsume.mockResolvedValue(true);
    mockModelInvoke.mockResolvedValue({ content: 'A cat' });
    mockCreateChatModel.mockReturnValue({
      model: { generate: generateFromInvokeMock(mockModelInvoke) },
      modelName: 'test-model',
    });
  });

  it('drops the provider block for an opted-out user whose vision key is their own', async () => {
    await runHistoryEnrichment(resolverFor('user', true));

    expect(mockCreateChatModel).toHaveBeenCalledTimes(1);
    expect(mockCreateChatModel).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'vision-key', skipProviderRouting: true })
    );
  });

  it('keeps the provider block when the vision key is the system key, even with the flag on', async () => {
    await runHistoryEnrichment(resolverFor('system', true));

    expect(mockCreateChatModel).toHaveBeenCalledTimes(1);
    const arg = mockCreateChatModel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.apiKey).toBe('vision-key');
    expect(arg.skipProviderRouting).toBeUndefined();
  });

  it('keeps the provider block for a user key that has not opted out', async () => {
    await runHistoryEnrichment(resolverFor('user', false));

    expect(mockCreateChatModel).toHaveBeenCalledTimes(1);
    const arg = mockCreateChatModel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.apiKey).toBe('vision-key');
    expect(arg.skipProviderRouting).toBeUndefined();
  });

  it('never invokes createChatModel when no vision key can be had', async () => {
    const apiKeyResolver = {
      tryResolveUserKey: vi.fn().mockResolvedValue(null),
      resolveApiKey: vi.fn().mockRejectedValue(new Error('No OPENROUTER_API_KEY configured')),
      resolveProviderRoutingOptOut: vi.fn().mockResolvedValue(false),
    } as unknown as ApiKeyResolver;

    await runHistoryEnrichment(apiKeyResolver);

    expect(apiKeyResolver.resolveApiKey).toHaveBeenCalled();
    expect(mockCreateChatModel).not.toHaveBeenCalled();
  });

  it('never invokes createChatModel when the key lookup throws', async () => {
    const apiKeyResolver = {
      tryResolveUserKey: vi.fn().mockRejectedValue(new Error('redis blip')),
      resolveApiKey: vi.fn().mockRejectedValue(new Error('redis blip')),
      resolveProviderRoutingOptOut: vi.fn().mockRejectedValue(new Error('redis blip')),
    } as unknown as ApiKeyResolver;

    await runHistoryEnrichment(apiKeyResolver);

    expect(apiKeyResolver.tryResolveUserKey).toHaveBeenCalled();
    expect(mockCreateChatModel).not.toHaveBeenCalled();
  });
});
