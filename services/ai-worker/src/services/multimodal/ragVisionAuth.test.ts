/**
 * Tests for resolveRagVisionAuth — the RAG-path cross-provider vision-auth helper.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { resolveRagVisionAuth, enrichRagHistory } from './ragVisionAuth.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

const { mockResolveVisionConfig, mockEnrichConversationHistory } = vi.hoisted(() => ({
  mockResolveVisionConfig: vi.fn(),
  mockEnrichConversationHistory: vi.fn(),
}));

vi.mock('./visionAuthResolver.js', () => ({
  resolveVisionConfig: mockResolveVisionConfig,
}));

vi.mock('../RAGUtils.js', () => ({
  enrichConversationHistory: (...args: unknown[]) => mockEnrichConversationHistory(...args),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

const PERSONALITY = {
  id: 'p1',
  name: 'Bot',
  model: 'z-ai/glm-5.2',
} as unknown as LoadedPersonality;
// A non-null sentinel — resolveVisionConfig is mocked, so the resolver is never actually invoked.
const RESOLVER = {} as unknown as ApiKeyResolver;
/**
 * Non-undefined so the forwarding of `requestId` is observable: it is the
 * idempotency anchor the guest piggyback vision tier meters admission by, and a
 * dropped anchor silently skips that tier rather than failing.
 */
const REQUEST_ID = 'req-sentinel-rag';

describe('resolveRagVisionAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the resolved vision key/provider/model on a resolved config', async () => {
    mockResolveVisionConfig.mockResolvedValue({
      kind: 'resolved',
      config: {
        apiKey: 'vision-key',
        provider: AIProvider.OpenRouter,
        model: 'google/gemma-4-31b-it',
        source: 'user',
        isGuestMode: false,
      },
    });

    const result = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'main-z.ai-key',
      mainProvider: AIProvider.ZaiCoding,
      requestId: REQUEST_ID,
      apiKeyResolver: RESOLVER,
    });

    expect(result).toEqual({
      userApiKey: 'vision-key',
      visionProvider: AIProvider.OpenRouter,
      model: 'google/gemma-4-31b-it',
    });
    expect(mockResolveVisionConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        personality: PERSONALITY,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'main-z.ai-key',
        userId: 'user-1',
        isGuestMode: false,
        requestId: REQUEST_ID,
      })
    );
  });

  it('returns unavailable (with no key) when the resolver fail-fasts', async () => {
    mockResolveVisionConfig.mockResolvedValue({
      kind: 'failFast',
      provider: AIProvider.OpenRouter,
    });

    const result = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'main-key',
      mainProvider: AIProvider.ZaiCoding,
      apiKeyResolver: RESOLVER,
    });

    expect(result).toEqual({ unavailable: true });
  });

  it('returns unavailable (with no key) when the resolver throws', async () => {
    mockResolveVisionConfig.mockRejectedValue(new Error('redis blip'));

    const result = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'main-key',
      mainProvider: AIProvider.ZaiCoding,
      apiKeyResolver: RESOLVER,
    });

    expect(result).toEqual({ unavailable: true });
  });

  it('skips resolution and returns the main key when no apiKeyResolver is wired', async () => {
    const result = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'main-key',
      mainProvider: AIProvider.ZaiCoding,
      // apiKeyResolver omitted
    });

    expect(result).toEqual({ userApiKey: 'main-key' });
    expect(mockResolveVisionConfig).not.toHaveBeenCalled();
  });

  it('skips resolution when there is no upstream main provider', async () => {
    const result = await resolveRagVisionAuth({
      personality: PERSONALITY,
      userId: 'user-1',
      isGuestMode: false,
      mainApiKey: 'main-key',
      mainProvider: undefined,
      apiKeyResolver: RESOLVER,
    });

    expect(result).toEqual({ userApiKey: 'main-key' });
    expect(mockResolveVisionConfig).not.toHaveBeenCalled();
  });
});

describe('enrichRagHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnrichConversationHistory.mockResolvedValue(undefined);
  });

  it('omits processImagesFn when visionAuth is unavailable so live vision cache-warming is skipped', async () => {
    const prisma = {} as unknown as PrismaClient;
    const context = {
      userId: 'user-1',
      rawConversationHistory: [],
    } as unknown as ConversationContext;

    await enrichRagHistory({
      prisma,
      context,
      personality: PERSONALITY,
      visionAuth: { unavailable: true },
      isGuestMode: false,
    });

    expect(mockEnrichConversationHistory).toHaveBeenCalledTimes(1);
    expect(mockEnrichConversationHistory).toHaveBeenCalledWith(
      context.rawConversationHistory,
      context.preprocessedExtendedContextAttachments,
      prisma,
      expect.anything(),
      undefined
    );
  });

  it('passes a processImagesFn callback when visionAuth is available', async () => {
    const prisma = {} as unknown as PrismaClient;
    const context = {
      userId: 'user-1',
      rawConversationHistory: [],
    } as unknown as ConversationContext;

    await enrichRagHistory({
      prisma,
      context,
      personality: PERSONALITY,
      visionAuth: {
        userApiKey: 'vision-key',
        visionProvider: AIProvider.OpenRouter,
        model: 'google/gemma-4-31b-it',
      },
      isGuestMode: false,
    });

    expect(mockEnrichConversationHistory).toHaveBeenCalledTimes(1);
    expect(mockEnrichConversationHistory).toHaveBeenCalledWith(
      context.rawConversationHistory,
      context.preprocessedExtendedContextAttachments,
      prisma,
      expect.anything(),
      expect.any(Function)
    );
  });
});
