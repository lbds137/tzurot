/**
 * Tests for the RAG-path vision helpers: the auth inputs and history enrichment.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { buildRagVisionAuth, keepOffOwnPlan, enrichRagHistory } from './ragVisionAuth.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

const { mockEnrichConversationHistory, mockProcessAttachments } = vi.hoisted(() => ({
  mockEnrichConversationHistory: vi.fn(),
  mockProcessAttachments: vi.fn(),
}));

vi.mock('../MultimodalProcessor.js', () => ({
  processAttachments: mockProcessAttachments,
  deriveApiKeySource: (isGuestMode: boolean, userApiKey: string | undefined): 'user' | 'system' =>
    !isGuestMode && userApiKey !== undefined ? 'user' : 'system',
}));

vi.mock('../RAGUtils.js', () => ({
  enrichConversationHistory: (...args: unknown[]) => mockEnrichConversationHistory(...args),
}));

vi.mock('../../redis.js', () => ({ visionDescriptionCache: {} }));

const PERSONALITY = {
  id: 'p1',
  name: 'Bot',
  model: 'z-ai/glm-5.2',
} as unknown as LoadedPersonality;
// A sentinel: nothing here calls the resolver.
const RESOLVER = {} as unknown as ApiKeyResolver;
/**
 * Non-undefined so the forwarding of `requestId` is observable: it is the
 * idempotency anchor the guest piggyback vision tier meters admission by, and a
 * dropped anchor silently skips that tier rather than failing.
 */
const REQUEST_ID = 'req-sentinel-rag';

const INPUTS = {
  personality: PERSONALITY,
  userId: 'user-1',
  isGuestMode: false,
  mainApiKey: 'main-z.ai-key',
  mainProvider: AIProvider.ZaiCoding,
  requestId: REQUEST_ID,
};

describe('buildRagVisionAuth', () => {
  it('carries every auth input into the bundle, with the own plan allowed', () => {
    const result = buildRagVisionAuth({ ...INPUTS, apiKeyResolver: RESOLVER });

    expect(result).toStrictEqual({ ...INPUTS, apiKeyResolver: RESOLVER });
  });

  it('still builds a bundle when there is no upstream main provider', () => {
    const result = buildRagVisionAuth({
      ...INPUTS,
      mainProvider: undefined,
      apiKeyResolver: RESOLVER,
    });

    expect(result).toMatchObject({ mainProvider: undefined, mainApiKey: 'main-z.ai-key' });
  });

  it('returns undefined when no apiKeyResolver is wired', () => {
    expect(buildRagVisionAuth(INPUTS)).toBeUndefined();
  });
});

describe('keepOffOwnPlan', () => {
  it('blocks the own plan without touching the source bundle', () => {
    const auth = buildRagVisionAuth({ ...INPUTS, apiKeyResolver: RESOLVER });

    expect(keepOffOwnPlan(auth)).toStrictEqual({ ...auth, ownPlanVision: 'blocked' });
    expect(auth).not.toHaveProperty('ownPlanVision');
  });

  it('passes an absent bundle through', () => {
    expect(keepOffOwnPlan(undefined)).toBeUndefined();
  });
});

describe('enrichRagHistory', () => {
  const prisma = {} as unknown as PrismaClient;
  const context = {
    userId: 'user-1',
    rawConversationHistory: [],
  } as unknown as ConversationContext;
  const attachments = [{ url: 'https://example.com/a.png' }] as unknown as AttachmentMetadata[];

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnrichConversationHistory.mockResolvedValue(undefined);
    mockProcessAttachments.mockResolvedValue([]);
  });

  /** Run enrichment, then run the image callback it handed to the history walk. */
  async function runImageCallback(
    options: Partial<Parameters<typeof enrichRagHistory>[0]>
  ): Promise<void> {
    await enrichRagHistory({
      prisma,
      context,
      personality: PERSONALITY,
      visionAuth: undefined,
      isGuestMode: false,
      ...options,
    });
    expect(mockEnrichConversationHistory).toHaveBeenCalledWith(
      context.rawConversationHistory,
      context.preprocessedExtendedContextAttachments,
      prisma,
      expect.anything(),
      expect.any(Function)
    );
    const callback = mockEnrichConversationHistory.mock.calls[0][4] as (
      atts: AttachmentMetadata[]
    ) => Promise<unknown>;
    await callback(attachments);
  }

  it('describes history images with the bundle, off the own plan and with no userApiKey', async () => {
    const visionAuth = buildRagVisionAuth({ ...INPUTS, apiKeyResolver: RESOLVER });

    await runImageCallback({ visionAuth, userApiKey: 'main-z.ai-key' });

    expect(mockProcessAttachments).toHaveBeenCalledWith(attachments, PERSONALITY, {
      isGuestMode: false,
      sttDispatch: undefined,
      visionAuth: { ...visionAuth, ownPlanVision: 'blocked' },
      loggingContext: { userId: 'user-1' },
    });
    expect(mockProcessAttachments.mock.calls[0][2]).not.toHaveProperty('userApiKey');
  });

  it('describes history images with the main key when there is no bundle', async () => {
    await runImageCallback({ userApiKey: 'main-key' });

    expect(mockProcessAttachments).toHaveBeenCalledWith(attachments, PERSONALITY, {
      isGuestMode: false,
      sttDispatch: undefined,
      userApiKey: 'main-key',
      loggingContext: { userId: 'user-1', apiKeySource: 'user' },
    });
  });
});
