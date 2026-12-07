/**
 * Wiring test for the RAG history-image vision path: `resolveRagVisionAuth` →
 * `enrichRagHistory` → real `processAttachments` → real `describeImage`, mocking
 * only the external boundary (`createChatModel`, redis, the image download, the
 * vision-config resolver). Asserts what crosses the `createChatModel` seam, so a
 * dropped opt-out (or a wrongly honored one) is caught.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { generateFromInvokeMock } from '@tzurot/test-utils/invokeMockChatModel';
import { resolveRagVisionAuth, enrichRagHistory } from './ragVisionAuth.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

const { mockResolveVisionConfig, mockCreateChatModel, mockModelInvoke } = vi.hoisted(() => ({
  mockResolveVisionConfig: vi.fn(),
  mockCreateChatModel: vi.fn(),
  mockModelInvoke: vi.fn(),
}));

vi.mock('./visionAuthResolver.js', () => ({
  resolveVisionConfig: mockResolveVisionConfig,
}));

vi.mock('../ModelFactory.js', () => ({
  createChatModel: (...args: unknown[]) => mockCreateChatModel(...args),
}));

vi.mock('../../redis.js', () => ({
  checkModelVisionSupport: vi.fn().mockResolvedValue(true),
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
const RESOLVER = {} as unknown as ApiKeyResolver;
const VISION_MODEL = 'google/gemma-4-31b-it';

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

async function runHistoryEnrichment(config: Record<string, unknown>): Promise<void> {
  mockResolveVisionConfig.mockResolvedValue({
    kind: 'resolved',
    config: {
      apiKey: 'vision-key',
      provider: AIProvider.OpenRouter,
      model: VISION_MODEL,
      isGuestMode: false,
      ...config,
    },
  });
  const visionAuth = await resolveRagVisionAuth({
    personality: PERSONALITY,
    userId: 'user-1',
    isGuestMode: false,
    mainApiKey: 'main-key',
    mainProvider: AIProvider.OpenRouter,
    apiKeyResolver: RESOLVER,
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
    mockModelInvoke.mockResolvedValue({ content: 'A cat' });
    mockCreateChatModel.mockReturnValue({
      model: { generate: generateFromInvokeMock(mockModelInvoke) },
      modelName: 'test-model',
    });
  });

  it('drops the provider block for an opted-out user whose vision key is their own', async () => {
    await runHistoryEnrichment({ source: 'user', providerRoutingOptOut: true });

    expect(mockCreateChatModel).toHaveBeenCalledTimes(1);
    expect(mockCreateChatModel).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'vision-key', skipProviderRouting: true })
    );
  });

  it('keeps the provider block when the vision key is the system key, even with the flag on', async () => {
    await runHistoryEnrichment({ source: 'system', providerRoutingOptOut: true });

    expect(mockCreateChatModel).toHaveBeenCalledTimes(1);
    const arg = mockCreateChatModel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.apiKey).toBe('vision-key');
    expect(arg.skipProviderRouting).toBeUndefined();
  });

  it('keeps the provider block for a user key that has not opted out', async () => {
    await runHistoryEnrichment({ source: 'user', providerRoutingOptOut: false });

    const arg = mockCreateChatModel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg.skipProviderRouting).toBeUndefined();
  });

  it('never invokes createChatModel when resolveVisionConfig returns failFast', async () => {
    mockResolveVisionConfig.mockResolvedValue({
      kind: 'failFast',
      provider: AIProvider.OpenRouter,
    });

    const visionAuth = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'user-zai-byok-secret',
      mainProvider: AIProvider.ZaiCoding,
      apiKeyResolver: RESOLVER,
    });
    await enrichRagHistory({
      prisma: {} as unknown as PrismaClient,
      context: historyWithLinkedImage(),
      personality: PERSONALITY,
      visionAuth,
      isGuestMode: false,
    });

    expect(visionAuth).toEqual({ unavailable: true });
    expect(mockCreateChatModel).not.toHaveBeenCalled();
  });

  it('never invokes createChatModel when resolveVisionConfig throws', async () => {
    mockResolveVisionConfig.mockRejectedValue(new Error('redis blip'));

    const visionAuth = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'user-zai-byok-secret',
      mainProvider: AIProvider.ZaiCoding,
      apiKeyResolver: RESOLVER,
    });
    await enrichRagHistory({
      prisma: {} as unknown as PrismaClient,
      context: historyWithLinkedImage(),
      personality: PERSONALITY,
      visionAuth,
      isGuestMode: false,
    });

    expect(visionAuth).toEqual({ unavailable: true });
    expect(mockCreateChatModel).not.toHaveBeenCalled();
  });
});
