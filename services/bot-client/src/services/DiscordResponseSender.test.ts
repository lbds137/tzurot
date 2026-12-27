/**
 * DiscordResponseSender Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DiscordResponseSender } from './DiscordResponseSender.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { Message } from 'discord.js';
import { DiscordAPIError, TextChannel, ThreadChannel } from 'discord.js';
import { splitMessage } from '@tzurot/common-types/utils/discord';
import { extractBareLinks } from '@tzurot/common-types/utils/replyLinks';
import { buildResultMetadataPassthrough } from '../utils/resultMetadataPassthrough.js';
import type { WebhookManager } from '../utils/WebhookManager.js';
import { PartialDeliveryError } from './partialDelivery.js';

// Mock dependencies
vi.mock('../redis.js', () => ({
  redisService: {
    storeWebhookMessage: vi.fn().mockResolvedValue(undefined),
    getWebhookPersonality: vi.fn(),
    getTTSAudio: vi.fn().mockResolvedValue(null),
    checkHealth: vi.fn(),
    close: vi.fn(),
  },
}));

const mockReportPersonaDmUndeliverable = vi.fn();
vi.mock('../utils/retentionGatewayCalls.js', () => ({
  reportPersonaDmUndeliverable: (...args: unknown[]) =>
    (mockReportPersonaDmUndeliverable as (...args: unknown[]) => unknown)(...args),
}));

const mockReportPresetNoticesShown = vi.fn().mockResolvedValue(true);
vi.mock('../utils/presetNoticeGatewayCalls.js', () => ({
  reportPresetNoticesShown: (...args: unknown[]) =>
    (mockReportPresetNoticesShown as (...args: unknown[]) => unknown)(...args),
}));

const mockReportModeEndedShown = vi.fn().mockResolvedValue(true);
vi.mock('../utils/modeEndedGatewayCalls.js', () => ({
  reportModeEndedShown: (...args: unknown[]) =>
    (mockReportModeEndedShown as (...args: unknown[]) => unknown)(...args),
}));

// Hoisted spy so individual tests can flip `isBotOwner` per case without
// re-mocking the whole common-types module. Default returns false (matches
// the prod path for non-owner users).
const { mockIsBotOwner } = vi.hoisted(() => ({
  mockIsBotOwner: vi.fn((_id: string) => false),
}));

vi.mock('@tzurot/common-types/utils/discord', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/discord')>(
    '@tzurot/common-types/utils/discord'
  );
  return {
    ...actual,
    splitMessage: vi.fn((content: string) => {
      // Simple mock: split on 2000 char boundaries
      const chunks: string[] = [];
      for (let i = 0; i < content.length; i += 2000) {
        chunks.push(content.slice(i, i + 2000));
      }
      return chunks.length > 0 ? chunks : [content];
    }),
  };
});

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: mockIsBotOwner,
  };
});

// Model-info link targets the footer renders. The visible name drops the
// vendor prefix and `:free`; the link keeps the full (encoded) id.
const SONNET_URL = 'https://openrouter.ai/anthropic/claude-sonnet-4.5';
const TEST_MODEL_URL = 'https://openrouter.ai/test-model';
const GROK_FREE_URL = 'https://openrouter.ai/x-ai/grok-4.1-fast%3Afree';
const GEMMA_FREE = 'google/gemma-3-27b:free';
const GEMMA_FREE_URL = 'https://openrouter.ai/google/gemma-3-27b%3Afree';
const GLM_47_DOCS_URL = 'https://docs.z.ai/guides/llm/glm-4.7';
const GLM_52_OPENROUTER_URL = 'https://openrouter.ai/z-ai/glm-5.2';

type SendOptions = Parameters<DiscordResponseSender['sendResponse']>[0];

describe('DiscordResponseSender', () => {
  let sender: DiscordResponseSender;
  let mockWebhookManager: {
    sendAsPersonality: ReturnType<typeof vi.fn>;
  };
  let mockPersonality: LoadedPersonality;

  beforeEach(() => {
    mockReportPresetNoticesShown.mockClear();
    mockWebhookManager = {
      sendAsPersonality: vi.fn().mockResolvedValue({ id: 'msg-123' }),
    };

    mockPersonality = {
      id: 'personality-123',
      name: 'TestBot',
      displayName: 'Test Bot',
      slug: 'testbot',
      systemPrompt: 'You are a test bot',
      model: 'test-model',
      provider: 'openrouter',
      temperature: 0.7,
      maxTokens: 1000,
      contextWindowTokens: 4000,
      characterInfo: 'Test bot character',
      personalityTraits: 'Helpful',
    } as LoadedPersonality;

    sender = new DiscordResponseSender(mockWebhookManager as unknown as WebhookManager);
  });

  describe('sendResponse - Webhook Channel', () => {
    /** Send through a guild webhook channel and return the content sent. */
    async function sendWebhookWith(extra: Partial<SendOptions>): Promise<string> {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });
      await sender.sendResponse({
        content: 'Response content',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ...extra,
      });
      return mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
    }

    it('should send response via webhook in guild channel', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      const result = await sender.sendResponse({
        content: 'Hello from bot!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledWith(
        mockChannel,
        mockPersonality,
        'Hello from bot!',
        undefined
      );
      expect(result.chunkMessageIds).toEqual(['msg-123']);
      expect(result.chunkCount).toBe(1);
    });

    it('should add model indicator when modelUsed is provided', async () => {
      // Exact provider slug renders verbatim as the bare link label.
      expect(await sendWebhookWith({ modelUsed: 'anthropic/claude-sonnet-4.5' })).toBe(
        'Response content' + `\n-# [anthropic/claude-sonnet-4.5](<${SONNET_URL}>)`
      );
    });

    it('should name the routed model with an auto router tag when modelUsed is a router alias', async () => {
      expect(
        await sendWebhookWith({ modelUsed: 'openrouter/auto', routedModel: 'anthropic/claude-x' })
      ).toBe(
        'Response content' +
          '\n-# [anthropic/claude-x](<https://openrouter.ai/anthropic/claude-x>) · auto router'
      );
    });

    it('should link to z.ai docs and tag via z.ai for zai-coding direct routes', async () => {
      expect(await sendWebhookWith({ modelUsed: 'glm-4.7', providerUsed: 'zai-coding' })).toBe(
        'Response content' + `\n-# [glm-4.7](<${GLM_47_DOCS_URL}>) · via z.ai`
      );
    });

    it('should link to OpenRouter with no z.ai tag for a post-fallthrough z-ai/-prefixed openrouter route', async () => {
      // When ProviderRouter fallthrough fires, providerUsed is 'openrouter'
      // and modelUsed is 'z-ai/<model>' — the request hit OpenRouter, so the
      // footer links to OpenRouter and carries no `via z.ai` tag.
      expect(await sendWebhookWith({ modelUsed: 'z-ai/glm-4.7', providerUsed: 'openrouter' })).toBe(
        'Response content' + '\n-# [z-ai/glm-4.7](<https://openrouter.ai/z-ai/glm-4.7>)'
      );
    });

    it('carries fallthroughTriggered through resultMetadataPassthrough without rendering a footer suffix', async () => {
      // The missing coding-plan key is the model card's to name, not the footer's.
      const generationResult = {
        requestId: 'req-fallthrough-1',
        success: true,
        content: 'Response content',
        metadata: {
          modelUsed: 'z-ai/glm-4.7',
          providerUsed: 'openrouter',
          fallthroughTriggered: true,
        },
      } satisfies LLMGenerationResult;

      const passthrough = buildResultMetadataPassthrough(generationResult);
      expect(passthrough.fallthroughTriggered).toBe(true);

      expect(await sendWebhookWith({ ...passthrough })).toBe(
        'Response content' + '\n-# [z-ai/glm-4.7](<https://openrouter.ai/z-ai/glm-4.7>)'
      );
    });

    it('should render a both-routes Failed line when fallbackFailureCategory is absent', async () => {
      // Promoted z.ai call failed AND the OpenRouter fallback failed without a
      // fallback category (e.g. older worker result) — falls back to `, both routes`.
      expect(
        await sendWebhookWith({
          content: 'Persona-voiced error content',
          modelUsed: 'glm-4.7',
          providerUsed: 'zai-coding',
          fallbackProviderAttempted: 'openrouter',
          failure: { category: 'server_error', referenceId: 'abc123' },
        })
      ).toBe(
        'Persona-voiced error content' +
          `\n-# [glm-4.7](<${GLM_47_DOCS_URL}>) · via z.ai` +
          '\n-# Failed: provider error, both routes · ref abc123'
      );
    });

    it('should render per-route failure reasons when fallbackFailureCategory is present', async () => {
      expect(
        await sendWebhookWith({
          content: 'Persona-voiced error content',
          modelUsed: 'glm-4.7',
          providerUsed: 'zai-coding',
          fallbackProviderAttempted: 'openrouter',
          fallbackFailureCategory: 'credit_exhaustion',
          failure: { category: 'rate_limit', referenceId: 'abc123' },
        })
      ).toBe(
        'Persona-voiced error content' +
          `\n-# [glm-4.7](<${GLM_47_DOCS_URL}>) · via z.ai` +
          '\n-# Failed: z.ai rate limited, OpenRouter out of credit · ref abc123'
      );
    });

    it('should render a single-route Failed line with its reference id', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'anthropic/claude-sonnet-4.5',
          failure: { category: 'credit_exhaustion', referenceId: 'abc123' },
        })
      ).toBe(
        'Response content' +
          `\n-# [anthropic/claude-sonnet-4.5](<${SONNET_URL}>)` +
          '\n-# Failed: out of credit · ref abc123'
      );
    });

    it('should name the z.ai route it left when a reasonless swap served the response', async () => {
      // Same model, different route: the z.ai coding plan failed and
      // OpenRouter served it. With no swap reason on the wire, the notice
      // names the route that was left.
      expect(
        await sendWebhookWith({
          modelUsed: 'z-ai/glm-5.2',
          providerUsed: 'openrouter',
          fallbackFromProvider: 'zai-coding',
        })
      ).toBe(
        'Response content' +
          `\n-# [z-ai/glm-5.2](<${GLM_52_OPENROUTER_URL}>)` +
          '\n-# Fallback: z.ai unavailable'
      );
    });

    it('should name the z.ai route and the reason when a rate-limited swap served the response', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'z-ai/glm-5.2',
          providerUsed: 'openrouter',
          fallbackFromProvider: 'zai-coding',
          quotaFallback: { fromModel: 'glm-5.2', category: 'rate_limit' },
        })
      ).toBe(
        'Response content' +
          `\n-# [z-ai/glm-5.2](<${GLM_52_OPENROUTER_URL}>)` +
          '\n-# Fallback: z.ai rate limited'
      );
    });

    it('should render no fallback line for the guest-mode substitution', async () => {
      // The guest swap happens every guest turn; the free tag already says it.
      expect(
        await sendWebhookWith({
          modelUsed: 'x-ai/grok-4.1-fast:free',
          isGuestMode: true,
          quotaFallback: { fromModel: 'anthropic/claude-sonnet-4.5', category: 'guest_mode' },
        })
      ).toBe('Response content' + `\n-# [x-ai/grok-4.1-fast:free](<${GROK_FREE_URL}>) · 🆓`);
    });

    it('should add the free tag on a Mode line when isGuestMode is true without a model', async () => {
      expect(await sendWebhookWith({ isGuestMode: true })).toBe(
        'Response content' + '\n-# Mode: 🆓'
      );
    });

    it('should add the free tag to the model line in guest mode', async () => {
      // Exact provider slug (including vendor prefix and `:free`) renders verbatim.
      expect(
        await sendWebhookWith({ modelUsed: 'x-ai/grok-4.1-fast:free', isGuestMode: true })
      ).toBe('Response content' + `\n-# [x-ai/grok-4.1-fast:free](<${GROK_FREE_URL}>) · 🆓`);
    });

    it('should render the piggyback-skipped notice when the flag and model arrive', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'openrouter/free',
          routedModel: GEMMA_FREE,
          piggybackSkipped: true,
          piggybackModel: 'z-ai/glm-5.3-flash',
        })
      ).toBe(
        'Response content' +
          `\n-# [${GEMMA_FREE}](<${GEMMA_FREE_URL}>) · free router` +
          '\n-# Fallback: z-ai/glm-5.3-flash unavailable'
      );
    });

    it('should render no piggyback notice without the flag', async () => {
      // With no routed model reported, the `openrouter/free` alias is
      // named verbatim and carries the free tag.
      expect(
        await sendWebhookWith({
          modelUsed: 'openrouter/free',
          piggybackModel: 'z-ai/glm-5.3-flash',
        })
      ).toBe(
        'Response content' + '\n-# [openrouter/free](<https://openrouter.ai/openrouter/free>) · 🆓'
      );
    });

    it("should render the piggyback notice but not the model line when footerStyle is 'off'", async () => {
      // The model line is hidden, but the Mode line still carries the mode
      // tags: the free tag keys off the SERVED model (demotion disclosure
      // rides the footer), so a non-guest :free serve keeps 🆓 under `off`.
      expect(
        await sendWebhookWith({
          modelUsed: 'openrouter/free',
          routedModel: GEMMA_FREE,
          piggybackSkipped: true,
          piggybackModel: 'z-ai/glm-5.3-flash',
          footerStyle: 'off',
        })
      ).toBe(
        'Response content' + '\n-# Mode: 🆓' + '\n-# Fallback: z-ai/glm-5.3-flash unavailable'
      );
    });

    it('should compose the model line (with its modes) before the piggyback notice', async () => {
      // `free router` already says free, so guest mode adds no 🆓 beside it.
      expect(
        await sendWebhookWith({
          modelUsed: 'openrouter/free',
          routedModel: GEMMA_FREE,
          isGuestMode: true,
          freshModeEnabled: true,
          piggybackSkipped: true,
          piggybackModel: 'z-ai/glm-5.3-flash',
        })
      ).toBe(
        'Response content' +
          `\n-# [${GEMMA_FREE}](<${GEMMA_FREE_URL}>) · free router · 🌱` +
          '\n-# Fallback: z-ai/glm-5.3-flash unavailable'
      );
    });

    it('should not add a footer when isGuestMode is false and nothing else applies', async () => {
      expect(await sendWebhookWith({ isGuestMode: false })).toBe('Response content');
    });

    it('should add the auto-reply tag to the model line when isAutoResponse is true with model', async () => {
      expect(
        await sendWebhookWith({ modelUsed: 'anthropic/claude-sonnet-4.5', isAutoResponse: true })
      ).toBe('Response content' + `\n-# [anthropic/claude-sonnet-4.5](<${SONNET_URL}>) · 📍`);
    });

    it('should add the auto-reply tag on a Mode line when isAutoResponse is true without model', async () => {
      expect(await sendWebhookWith({ isAutoResponse: true })).toBe(
        'Response content' + '\n-# Mode: 📍'
      );
    });

    it('should add model, free and auto-reply on one line', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'x-ai/grok-4.1-fast:free',
          isGuestMode: true,
          isAutoResponse: true,
        })
      ).toBe('Response content' + `\n-# [x-ai/grok-4.1-fast:free](<${GROK_FREE_URL}>) · 🆓 📍`);
    });

    it('should add the fresh tag when freshModeEnabled is true', async () => {
      expect(await sendWebhookWith({ modelUsed: 'test-model', freshModeEnabled: true })).toBe(
        'Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>) · 🌱`
      );
    });

    it('should not add the fresh tag when freshModeEnabled is false', async () => {
      expect(await sendWebhookWith({ modelUsed: 'test-model', freshModeEnabled: false })).toBe(
        'Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>)`
      );
    });

    it('should add model, free, fresh and auto-reply on one line', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'x-ai/grok-4.1-fast:free',
          isGuestMode: true,
          isAutoResponse: true,
          freshModeEnabled: true,
        })
      ).toBe('Response content' + `\n-# [x-ai/grok-4.1-fast:free](<${GROK_FREE_URL}>) · 🆓 🌱 📍`);
    });

    it('should add the incognito tag when incognitoModeActive is true', async () => {
      expect(await sendWebhookWith({ modelUsed: 'test-model', incognitoModeActive: true })).toBe(
        'Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>) · 👻`
      );
    });

    it('should not add the incognito tag when incognitoModeActive is false', async () => {
      expect(await sendWebhookWith({ modelUsed: 'test-model', incognitoModeActive: false })).toBe(
        'Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>)`
      );
    });

    it('should add the off-record tag for a session incognito turn with fresh off', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'test-model',
          incognitoModeActive: true,
          incognitoKind: 'session',
        })
      ).toBe('Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>) · 🤫`);
    });

    it('should add the stranger tag for a summoned incognito turn', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'test-model',
          incognitoModeActive: true,
          incognitoKind: 'summon',
        })
      ).toBe('Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>) · 🫥`);
    });

    it('should add model, free, fresh, incognito and auto-reply on one line', async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'x-ai/grok-4.1-fast:free',
          isGuestMode: true,
          isAutoResponse: true,
          freshModeEnabled: true,
          incognitoModeActive: true,
        })
      ).toBe(
        'Response content' + `\n-# [x-ai/grok-4.1-fast:free](<${GROK_FREE_URL}>) · 🆓 🌱 👻 📍`
      );
    });

    it('should add the late tag when isLateReply is true', async () => {
      expect(await sendWebhookWith({ modelUsed: 'test-model', isLateReply: true })).toBe(
        'Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>) · ⏰`
      );
    });

    it("should spell tags out when footerStyle is 'words'", async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'test-model',
          footerStyle: 'words',
          freshModeEnabled: true,
          isAutoResponse: true,
        })
      ).toBe('Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>) · fresh · auto-reply`);
    });

    it("should hide the model line when footerStyle is 'off'", async () => {
      expect(
        await sendWebhookWith({ modelUsed: 'anthropic/claude-sonnet-4.5', footerStyle: 'off' })
      ).toBe('Response content');
    });

    it("should show the auto-reply tag on a Mode line when footerStyle is 'off' and isAutoResponse is true", async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'anthropic/claude-sonnet-4.5',
          isAutoResponse: true,
          footerStyle: 'off',
        })
      ).toBe('Response content' + '\n-# Mode: 📍');
    });

    it("should keep the mode tags and the fallback notice when footerStyle is 'off'", async () => {
      expect(
        await sendWebhookWith({
          modelUsed: 'test-model',
          isGuestMode: true,
          freshModeEnabled: true,
          incognitoModeActive: true,
          quotaFallback: { fromModel: 'anthropic/claude-sonnet-4.5', category: 'quota_exceeded' },
          footerStyle: 'off',
        })
      ).toBe('Response content' + '\n-# Mode: 🆓 🌱 👻' + '\n-# Fallback: usage limit reached');
    });

    it('should not add the auto-reply tag when isAutoResponse is false', async () => {
      expect(await sendWebhookWith({ modelUsed: 'test-model', isAutoResponse: false })).toBe(
        'Response content' + `\n-# [test-model](<${TEST_MODEL_URL}>)`
      );
    });

    it('should handle chunked messages', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      // Create long content that will be chunked
      const longContent = 'x'.repeat(3000);

      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockResolvedValueOnce({ id: 'msg-2' });

      const result = await sender.sendResponse({
        content: longContent,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(2);
      expect(result.chunkMessageIds).toEqual(['msg-1', 'msg-2']);
      expect(result.chunkCount).toBe(2);
    });

    it('should append model indicator to LAST chunk only (preserves newline)', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      // Create content that will be chunked into 2 parts
      const longContent = 'x'.repeat(3000);

      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockResolvedValueOnce({ id: 'msg-2' });

      await sender.sendResponse({
        content: longContent,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        modelUsed: 'test-model',
      });

      // First chunk should NOT have model indicator
      const firstChunk = mockWebhookManager.sendAsPersonality.mock.calls[0][2];
      expect(firstChunk).not.toContain('-# [test-model]');

      // Last chunk SHOULD have model indicator with newline preserved
      const lastChunk = mockWebhookManager.sendAsPersonality.mock.calls[1][2];
      expect(lastChunk).toMatch(/\n-# \[test-model\]/);
    });

    it('propagates a webhook send failure instead of returning a short id list', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      const longContent = 'x'.repeat(3000);
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockRejectedValueOnce(new Error('webhook 500'));

      await expect(
        sender.sendResponse({
          content: longContent,
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
      ).rejects.toThrow('webhook 500');

      // The loop aborts on the failed chunk, but the throw is no longer the
      // bare original error — `sendResponse` wraps it into a
      // `PartialDeliveryError` carrying chunk 1's id (`msg-1`), pinned by the
      // partial-delivery cases below. `.toThrow('webhook 500')` still passes
      // because the wrapper embeds the original error's message text.
      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(2);
    });

    it('wraps a mid-stream webhook failure into a PartialDeliveryError carrying the delivered chunk', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      // 'word '.repeat(450) is 2250 chars — splits into exactly 2 chunks
      // under the 2000-char mock splitter.
      const content = 'word '.repeat(450);
      const sendError = new Error('webhook 500');
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockRejectedValueOnce(sendError);

      const sendPromise = sender.sendResponse({
        content,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      const caught = (await sendPromise.catch((e: unknown) => e)) as PartialDeliveryError;

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(2);
      expect(caught).toBeInstanceOf(PartialDeliveryError);
      expect(caught.chunkMessageIds).toEqual(['msg-1']);
      expect(caught.deliveredContent).toBe(
        mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string
      );
      expect(caught.cause).toBe(sendError);
      expect(caught.message).toContain('webhook 500');
    });

    it('keeps every real chunk in a PartialDeliveryError when the standalone footer chunk fails', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      // 2 real chunks (2000 + 1990 chars); the `modelUsed: 'test-model'`
      // footer doesn't fit into the 1990-char chunk, so it becomes chunk 3.
      const content = 'a'.repeat(2000) + 'b'.repeat(1990);
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockResolvedValueOnce({ id: 'msg-2' })
        .mockRejectedValueOnce(new Error('footer send 500'));

      const sendPromise = sender.sendResponse({
        content,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        modelUsed: 'test-model',
      });

      const caught = (await sendPromise.catch((e: unknown) => e)) as PartialDeliveryError;

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(3);
      // Fixture self-check: the footer really did land as its own chunk.
      const thirdChunk = mockWebhookManager.sendAsPersonality.mock.calls[2][2] as string;
      expect(thirdChunk.startsWith('-# [test-model]')).toBe(true);
      expect(caught).toBeInstanceOf(PartialDeliveryError);
      expect(caught.chunkMessageIds).toEqual(['msg-1', 'msg-2']);
      expect(caught.deliveredContent).toBe('a'.repeat(2000) + '\n' + 'b'.repeat(1990));
      expect(caught.deliveredContent).not.toContain('-# [test-model]');
      expect(caught.message).toContain('2 of 3 chunks');
    });

    it('propagates the original error unchanged when the FIRST webhook chunk fails', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      const content = 'word '.repeat(450);
      const sendError = new Error('webhook 500 on first chunk');
      mockWebhookManager.sendAsPersonality.mockRejectedValueOnce(sendError);

      const caught = (await sender
        .sendResponse({
          content,
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
        .catch((e: unknown) => e)) as unknown;

      expect(caught).toBe(sendError);
      expect(caught).not.toBeInstanceOf(PartialDeliveryError);
    });
  });

  describe('sendResponse - DM Channel', () => {
    it('should send response via channel.send in DM (no reply indicator)', async () => {
      const mockChannel = createMockTextChannel('dm-123');
      const mockMessage = createMockMessage(mockChannel, null); // DM has no guild
      (mockChannel.send as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'dm-msg-123' });

      const result = await sender.sendResponse({
        content: 'Hello in DM!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      expect(mockChannel.send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Test Bot:'),
        })
      );
      expect(mockChannel.send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Hello in DM!'),
        })
      );
      expect(result.chunkMessageIds).toEqual(['dm-msg-123']);
    });

    it('should add personality prefix before chunking in DMs', async () => {
      const mockChannel = createMockTextChannel('dm-123');
      const mockMessage = createMockMessage(mockChannel, null);
      (mockChannel.send as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ id: 'dm-msg-1' })
        .mockResolvedValueOnce({ id: 'dm-msg-2' });

      // Long content for chunking
      const longContent = 'x'.repeat(3000);

      const result = await sender.sendResponse({
        content: longContent,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      // Should have added prefix before chunking
      const firstCallArg = (mockChannel.send as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(firstCallArg.content).toContain('**Test Bot:**');

      expect(result.chunkMessageIds).toEqual(['dm-msg-1', 'dm-msg-2']);
      expect(result.chunkCount).toBe(2);
    });

    it('wraps a mid-stream DM failure into a PartialDeliveryError with the prefix stripped from delivered content', async () => {
      const mockChannel = createMockTextChannel('dm-123');
      const mockMessage = createMockMessage(mockChannel, null);
      const sendError = new Error('dm send failed on chunk 3');
      const sendMock = mockChannel.send as ReturnType<typeof vi.fn>;
      sendMock
        .mockResolvedValueOnce({ id: 'dm-1' })
        .mockResolvedValueOnce({ id: 'dm-2' })
        .mockRejectedValueOnce(sendError);

      // 'word '.repeat(1000) is 5000 chars; with the 14-char DM prefix the
      // raw content is 5014 chars — splits into exactly 3 chunks under the
      // 2000-char mock splitter.
      const content = 'word '.repeat(1000);

      const caught = (await sender
        .sendResponse({
          content,
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
        .catch((e: unknown) => e)) as PartialDeliveryError;

      expect(sendMock).toHaveBeenCalledTimes(3);
      expect(caught).toBeInstanceOf(PartialDeliveryError);
      expect(caught.chunkMessageIds).toEqual(['dm-1', 'dm-2']);
      expect(caught.cause).toBe(sendError);

      const sent0 = (sendMock.mock.calls[0][0] as { content: string }).content;
      const sent1 = (sendMock.mock.calls[1][0] as { content: string }).content;
      const prefix = '**Test Bot:** ';
      expect(caught.deliveredContent).not.toContain('**Test Bot:**');
      expect(caught.deliveredContent).toBe(sent0.slice(prefix.length) + '\n' + sent1);
    });

    it('propagates the original error unchanged when the FIRST DM chunk fails', async () => {
      const mockChannel = createMockTextChannel('dm-123');
      const mockMessage = createMockMessage(mockChannel, null);
      const sendError = new Error('dm send failed on chunk 1');
      (mockChannel.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(sendError);

      const caught = (await sender
        .sendResponse({
          content: 'word '.repeat(1000),
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
        .catch((e: unknown) => e)) as unknown;

      expect(caught).toBe(sendError);
      expect(caught).not.toBeInstanceOf(PartialDeliveryError);
    });
  });

  describe('sendResponse - DM permanent-failure stamping', () => {
    beforeEach(() => {
      mockReportPersonaDmUndeliverable.mockClear();
    });

    function createMockDmChannel(id: string, recipientId: string) {
      const mockChannel = createMockTextChannel(id);
      mockChannel.recipientId = recipientId;
      return mockChannel;
    }

    it('reports 50007 as permanent and still propagates the failure', async () => {
      const mockChannel = createMockDmChannel('dm-1', '111111111111111111');
      const mockMessage = createMockMessage(mockChannel, null);
      const blocked = new DiscordAPIError(
        { code: 50007, message: 'Cannot send messages to this user' },
        50007,
        403,
        'POST',
        'url',
        {}
      );
      (mockChannel.send as ReturnType<typeof vi.fn>).mockRejectedValue(blocked);

      await expect(
        sender.sendResponse({
          content: 'Hello in DM!',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
        // toBe, not toThrow(): the caller's failure handling is unchanged only
        // if the ORIGINAL error object propagates, not merely some error.
      ).rejects.toBe(blocked);

      expect(mockReportPersonaDmUndeliverable).toHaveBeenCalledWith('111111111111111111', '50007');
    });

    it('wraps a permanent-classification failure into a PartialDeliveryError when a chunk was already delivered', async () => {
      const mockChannel = createMockDmChannel('dm-partial-1', '666666666666666666');
      const mockMessage = createMockMessage(mockChannel, null);
      const blocked = new DiscordAPIError(
        { code: 50007, message: 'Cannot send messages to this user' },
        50007,
        403,
        'POST',
        'url',
        {}
      );
      (mockChannel.send as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ id: 'dm-1' })
        .mockRejectedValueOnce(blocked);

      const caught = (await sender
        .sendResponse({
          content: 'word '.repeat(1000),
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
        .catch((e: unknown) => e)) as PartialDeliveryError;

      expect(caught).toBeInstanceOf(PartialDeliveryError);
      expect(caught.cause).toBe(blocked);
      expect(mockReportPersonaDmUndeliverable).toHaveBeenCalledTimes(1);
      expect(mockReportPersonaDmUndeliverable).toHaveBeenCalledWith('666666666666666666', '50007');
    });

    it('reports 50278 as permanent and still propagates the failure', async () => {
      const mockChannel = createMockDmChannel('dm-2', '222222222222222222');
      const mockMessage = createMockMessage(mockChannel, null);
      const noMutualGuilds = new DiscordAPIError(
        { code: 50278, message: 'No mutual guilds' },
        50278,
        403,
        'POST',
        'url',
        {}
      );
      (mockChannel.send as ReturnType<typeof vi.fn>).mockRejectedValue(noMutualGuilds);

      await expect(
        sender.sendResponse({
          content: 'Hello in DM!',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
      ).rejects.toBe(noMutualGuilds);

      expect(mockReportPersonaDmUndeliverable).toHaveBeenCalledWith('222222222222222222', '50278');
    });

    it('does NOT report a transient failure, and still propagates it', async () => {
      const mockChannel = createMockDmChannel('dm-3', '333333333333333333');
      const mockMessage = createMockMessage(mockChannel, null);
      const serverError = new DiscordAPIError(
        { code: 0, message: 'Internal Server Error' },
        500,
        500,
        'POST',
        'url',
        {}
      );
      (mockChannel.send as ReturnType<typeof vi.fn>).mockRejectedValue(serverError);

      await expect(
        sender.sendResponse({
          content: 'Hello in DM!',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
      ).rejects.toBe(serverError);

      expect(mockReportPersonaDmUndeliverable).not.toHaveBeenCalled();
    });

    it('does NOT report a bot-level failure (20026), and still propagates it', async () => {
      const mockChannel = createMockDmChannel('dm-5', '555555555555555555');
      const mockMessage = createMockMessage(mockChannel, null);
      const quarantined = new DiscordAPIError(
        { code: 20026, message: 'Bot quarantined' },
        20026,
        403,
        'POST',
        'url',
        {}
      );
      (mockChannel.send as ReturnType<typeof vi.fn>).mockRejectedValue(quarantined);

      await expect(
        sender.sendResponse({
          content: 'Hello in DM!',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
        })
      ).rejects.toBe(quarantined);

      expect(mockReportPersonaDmUndeliverable).not.toHaveBeenCalled();
    });

    it('does NOT report on a successful DM send', async () => {
      const mockChannel = createMockDmChannel('dm-4', '444444444444444444');
      const mockMessage = createMockMessage(mockChannel, null);
      (mockChannel.send as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'dm-msg-ok' });

      await sender.sendResponse({
        content: 'Hello in DM!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      expect(mockReportPersonaDmUndeliverable).not.toHaveBeenCalled();
    });
  });

  describe('sendResponse - Thread Channel', () => {
    it('should send via webhook in thread (guild context)', async () => {
      const mockChannel = createMockThreadChannel('thread-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Thread message',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledWith(
        mockChannel,
        mockPersonality,
        'Thread message',
        undefined
      );
    });
  });

  /**
   * Systematic tests for all 16 realistic indicator combinations.
   *
   * For successful AI responses, modelUsed is always present (set by LLMInvoker).
   * The 4 boolean flags (isAutoResponse, isGuestMode, freshModeEnabled, incognitoModeActive)
   * give 2^4 = 16 combinations.
   *
   * Expected footer format:
   * - Line 1: [name](<url>) [· <mode emoji>]
   */
  describe('sendResponse - Indicator Combinations (systematic)', () => {
    // All 16 flag combinations. `tags` is the compact tag segment each one
    // renders on the model line: emoji in the fixed order 🆓 🌱 👻 📍,
    // space-joined, '' when no mode is active.
    const combinations = [
      // No incognito (8 combinations)
      {
        name: 'model only (no flags)',
        flags: {
          isAutoResponse: false,
          isGuestMode: false,
          freshModeEnabled: false,
          incognitoModeActive: false,
        },
        tags: '',
      },
      {
        name: 'model + auto',
        flags: {
          isAutoResponse: true,
          isGuestMode: false,
          freshModeEnabled: false,
          incognitoModeActive: false,
        },
        tags: '📍',
      },
      {
        name: 'model + guest',
        flags: {
          isAutoResponse: false,
          isGuestMode: true,
          freshModeEnabled: false,
          incognitoModeActive: false,
        },
        tags: '🆓',
      },
      {
        name: 'model + fresh',
        flags: {
          isAutoResponse: false,
          isGuestMode: false,
          freshModeEnabled: true,
          incognitoModeActive: false,
        },
        tags: '🌱',
      },
      {
        name: 'model + auto + guest',
        flags: {
          isAutoResponse: true,
          isGuestMode: true,
          freshModeEnabled: false,
          incognitoModeActive: false,
        },
        tags: '🆓 📍',
      },
      {
        name: 'model + auto + fresh',
        flags: {
          isAutoResponse: true,
          isGuestMode: false,
          freshModeEnabled: true,
          incognitoModeActive: false,
        },
        tags: '🌱 📍',
      },
      {
        name: 'model + guest + fresh',
        flags: {
          isAutoResponse: false,
          isGuestMode: true,
          freshModeEnabled: true,
          incognitoModeActive: false,
        },
        tags: '🆓 🌱',
      },
      {
        name: 'model + auto + guest + fresh',
        flags: {
          isAutoResponse: true,
          isGuestMode: true,
          freshModeEnabled: true,
          incognitoModeActive: false,
        },
        tags: '🆓 🌱 📍',
      },
      // With incognito (8 combinations)
      {
        name: 'model + incognito',
        flags: {
          isAutoResponse: false,
          isGuestMode: false,
          freshModeEnabled: false,
          incognitoModeActive: true,
        },
        tags: '👻',
      },
      {
        name: 'model + auto + incognito',
        flags: {
          isAutoResponse: true,
          isGuestMode: false,
          freshModeEnabled: false,
          incognitoModeActive: true,
        },
        tags: '👻 📍',
      },
      {
        name: 'model + guest + incognito',
        flags: {
          isAutoResponse: false,
          isGuestMode: true,
          freshModeEnabled: false,
          incognitoModeActive: true,
        },
        tags: '🆓 👻',
      },
      {
        name: 'model + fresh + incognito (both privacy modes)',
        flags: {
          isAutoResponse: false,
          isGuestMode: false,
          freshModeEnabled: true,
          incognitoModeActive: true,
        },
        tags: '🌱 👻',
      },
      {
        name: 'model + auto + guest + incognito',
        flags: {
          isAutoResponse: true,
          isGuestMode: true,
          freshModeEnabled: false,
          incognitoModeActive: true,
        },
        tags: '🆓 👻 📍',
      },
      {
        name: 'model + auto + fresh + incognito',
        flags: {
          isAutoResponse: true,
          isGuestMode: false,
          freshModeEnabled: true,
          incognitoModeActive: true,
        },
        tags: '🌱 👻 📍',
      },
      {
        name: 'model + guest + fresh + incognito',
        flags: {
          isAutoResponse: false,
          isGuestMode: true,
          freshModeEnabled: true,
          incognitoModeActive: true,
        },
        tags: '🆓 🌱 👻',
      },
      {
        name: 'all five indicators',
        flags: {
          isAutoResponse: true,
          isGuestMode: true,
          freshModeEnabled: true,
          incognitoModeActive: true,
        },
        tags: '🆓 🌱 👻 📍',
      },
    ];

    it.each(combinations)(
      'should render correct indicators for: $name',
      async ({ flags, tags }) => {
        const mockChannel = createMockTextChannel('channel-123');
        const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

        await sender.sendResponse({
          content: 'Test response',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          modelUsed: 'test-model',
          ...flags,
        });

        const calledContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2];
        const modelLine = `\n-# [test-model](<${TEST_MODEL_URL}>)`;
        expect(calledContent).toBe('Test response' + modelLine + (tags === '' ? '' : ` · ${tags}`));
      }
    );

    it('should render every tag on the model line in order (free, fresh, incognito, auto-reply)', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Test',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        modelUsed: 'test-model',
        isAutoResponse: true,
        isGuestMode: true,
        freshModeEnabled: true,
        incognitoModeActive: true,
      });

      const calledContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      const footerLines = calledContent.split('\n').filter(line => line.startsWith('-#'));
      expect(footerLines).toHaveLength(1);
      const line = footerLines[0];

      const modelPos = line.indexOf('[test-model]');
      const guestPos = line.indexOf('🆓');
      const freshPos = line.indexOf('🌱');
      const incognitoPos = line.indexOf('👻');
      const autoPos = line.indexOf('📍');

      expect(modelPos).toBeGreaterThanOrEqual(0);
      expect(modelPos).toBeLessThan(guestPos);
      expect(guestPos).toBeLessThan(freshPos);
      expect(freshPos).toBeLessThan(incognitoPos);
      expect(incognitoPos).toBeLessThan(autoPos);
    });

    it('should keep the footer to one line with all indicators', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Response',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        modelUsed: 'anthropic/claude-sonnet-4.5',
        isAutoResponse: true,
        isGuestMode: true,
        freshModeEnabled: true,
        incognitoModeActive: true,
      });

      const calledContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      expect(calledContent).toBe(
        'Response' + `\n-# [anthropic/claude-sonnet-4.5](<${SONNET_URL}>) · 🆓 🌱 👻 📍`
      );
    });
  });

  describe('sendResponse - TTS Audio', () => {
    it('should attach audio file to last webhook chunk when ttsAudioKey present', async () => {
      const { redisService } = await import('../redis.js');
      const audioBuffer = Buffer.from([0x52, 0x49, 0x46, 0x46]);
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(audioBuffer);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Hello from bot!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:job-123',
      });

      expect(redisService.getTTSAudio).toHaveBeenCalledWith('tts-audio:job-123');
      // 4th argument is the files array
      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3];
      expect(filesArg).toEqual([
        {
          attachment: audioBuffer,
          // Filename embeds bot clientId + personality slug + timestamp so the
          // STT path can recognize forwards of our own TTS output. See
          // botAudioClassifier.ts.
          name: expect.stringMatching(/^mock-bot-client-id-testbot-[a-z0-9]+\.wav$/) as string,
        },
      ]);
    });

    it('should not attach audio when ttsAudioKey is not present', async () => {
      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Hello!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      // 4th argument should be undefined (no files)
      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3];
      expect(filesArg).toBeUndefined();
    });

    it('should not attach audio when Redis returns null (expired)', async () => {
      const { redisService } = await import('../redis.js');
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(null);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Hello!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:expired',
      });

      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3];
      expect(filesArg).toBeUndefined();
    });

    it('should attach over-size notice when audio exceeds Discord file size limit', async () => {
      const { redisService } = await import('../redis.js');
      // Fake a buffer-like object with length > 8 MB to avoid OOM from real allocation
      const oversizedBuffer = { length: 9 * 1024 * 1024 } as unknown as Buffer;
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(oversizedBuffer);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Hello!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:oversized',
      });

      // User gets a visible signal — a tiny text attachment — instead of a silent drop
      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3] as
        { attachment: Buffer; name: string }[] | undefined;
      expect(filesArg).toBeDefined();
      expect(filesArg).toHaveLength(1);
      expect(filesArg![0].name).toBe('voice_omitted_too_long.txt');
      // Notice body mentions the actual size so users can infer cause
      const noticeText = filesArg![0].attachment.toString('utf-8');
      expect(noticeText).toContain('9.00 MB');
      expect(noticeText).toContain('Discord limit 8 MB');
    });

    it('should use .ogg extension for audio/ogg content type', async () => {
      const { redisService } = await import('../redis.js');
      const audioBuffer = Buffer.from([0x4f, 0x67, 0x67, 0x53]); // "OggS" magic
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(audioBuffer);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Hello!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:opus',
        ttsAudioContentType: 'audio/ogg',
      });

      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3] as
        { attachment: Buffer; name: string }[] | undefined;
      expect(filesArg).toBeDefined();
      expect(filesArg![0].name).toMatch(/^mock-bot-client-id-testbot-[a-z0-9]+\.ogg$/);
    });

    it('should attach audio to last chunk only for multi-chunk responses', async () => {
      const { redisService } = await import('../redis.js');
      const audioBuffer = Buffer.from([0x52, 0x49, 0x46, 0x46]);
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(audioBuffer);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockResolvedValueOnce({ id: 'msg-2' });

      await sender.sendResponse({
        content: 'x'.repeat(3000),
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:job-123',
      });

      // First chunk: no files
      const firstFiles = mockWebhookManager.sendAsPersonality.mock.calls[0][3];
      expect(firstFiles).toBeUndefined();

      // Last chunk: has files
      const lastFiles = mockWebhookManager.sendAsPersonality.mock.calls[1][3];
      expect(lastFiles).toEqual([
        {
          attachment: audioBuffer,
          name: expect.stringMatching(/^mock-bot-client-id-testbot-[a-z0-9]+\.wav$/) as string,
        },
      ]);
    });

    it('should use .mp3 extension when ttsAudioContentType is audio/mpeg', async () => {
      const { redisService } = await import('../redis.js');
      const audioBuffer = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(audioBuffer);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });

      await sender.sendResponse({
        content: 'Hello from ElevenLabs!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:job-el',
        ttsAudioContentType: 'audio/mpeg',
      });

      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3];
      expect(filesArg).toEqual([
        {
          attachment: audioBuffer,
          name: expect.stringMatching(/^mock-bot-client-id-testbot-[a-z0-9]+\.mp3$/) as string,
        },
      ]);
    });

    it('falls back to legacy voice.{ext} filename when client identity is unavailable', async () => {
      // Defensive fallback: discord.js types `client.user` as optional, so
      // when it's undefined we use the legacy filename shape rather than
      // crashing or building a malformed `undefined-{slug}-...` filename.
      // The receive-side classifier won't recognize the legacy shape, so a
      // forward of such audio would re-transcribe — strictly safer than
      // blocking the upload.
      const { redisService } = await import('../redis.js');
      const audioBuffer = Buffer.from([0x52, 0x49, 0x46, 0x46]);
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(audioBuffer);

      const mockChannel = createMockTextChannel('channel-123');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-123' });
      // Override the default mock client.user.id to undefined.
      (mockMessage as unknown as { client: { user: undefined } }).client = { user: undefined };

      await sender.sendResponse({
        content: 'Hello!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:job-no-client',
      });

      const filesArg = mockWebhookManager.sendAsPersonality.mock.calls[0][3];
      expect(filesArg).toEqual([{ attachment: audioBuffer, name: 'voice.wav' }]);
    });

    it('should attach audio to DM via object send form', async () => {
      const { redisService } = await import('../redis.js');
      const audioBuffer = Buffer.from([0x52, 0x49, 0x46, 0x46]);
      vi.mocked(redisService.getTTSAudio).mockResolvedValue(audioBuffer);

      const mockChannel = createMockTextChannel('dm-123');
      const mockMessage = createMockMessage(mockChannel, null);
      (mockChannel.send as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'dm-msg-123' });

      await sender.sendResponse({
        content: 'Hello in DM!',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsAudioKey: 'tts-audio:job-123',
      });

      expect(mockChannel.send).toHaveBeenCalledWith({
        content: expect.stringContaining('Test Bot:'),
        files: [
          {
            attachment: audioBuffer,
            name: expect.stringMatching(/^mock-bot-client-id-testbot-[a-z0-9]+\.wav$/) as string,
          },
        ],
      });
    });
  });

  describe('sendResponse - TTS owner-only notices', () => {
    const noticeText = 'Voice reference for "emily" is 45.0s, exceeding 30s limit.';

    it('renders the notice when recipient is the bot owner', async () => {
      mockIsBotOwner.mockImplementation((id: string) => id === 'owner-id');
      const mockChannel = createMockTextChannel('channel-1');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-1' });

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsNotices: [noticeText],
        recipientUserId: 'owner-id',
      });

      const sentContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      expect(sentContent).toBe(`Hello.\n-# Voice: ${noticeText}`);
    });

    it('omits the notice when recipient is not the bot owner', async () => {
      mockIsBotOwner.mockReturnValue(false);
      const mockChannel = createMockTextChannel('channel-2');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-2' });

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsNotices: [noticeText],
        recipientUserId: 'someone-else',
      });

      const sentContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      expect(sentContent).toBe('Hello.');
    });

    it('omits the notice when recipientUserId is missing (fail-closed)', async () => {
      mockIsBotOwner.mockImplementation(() => true); // even if check would pass
      const mockChannel = createMockTextChannel('channel-3');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-3' });

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsNotices: [noticeText],
        // recipientUserId intentionally absent
      });

      const sentContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      expect(sentContent).toBe('Hello.');
      expect(mockIsBotOwner).not.toHaveBeenCalled();
    });

    it('omits the notice when the array is empty (defensive guard)', async () => {
      // Distinct from `ttsNotices: undefined` — verifies the explicit `length === 0`
      // branch in `buildOwnerOnlyVoiceLine`. An owner sending a response with
      // an empty notice array should see no Voice line AND no isBotOwner check.
      mockIsBotOwner.mockImplementation(() => true);
      const mockChannel = createMockTextChannel('channel-empty');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-empty' });

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsNotices: [],
        recipientUserId: 'owner-id',
      });

      const sentContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      expect(sentContent).toBe('Hello.');
      expect(mockIsBotOwner).not.toHaveBeenCalled();
    });

    it('escapes markdown in the notice (defends against slug-injected formatting)', async () => {
      mockIsBotOwner.mockImplementation((id: string) => id === 'owner-id');
      const mockChannel = createMockTextChannel('channel-5');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-5' });

      // A malicious or accidental slug containing markdown would otherwise
      // render with unintended formatting in Discord. The slug travels
      // through ai-worker → bot-client unescaped; the sender must escape
      // before rendering.
      const notice = 'Voice reference for "*evil_slug*" exceeds limit.';

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsNotices: [notice],
        recipientUserId: 'owner-id',
      });

      const sentContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      // discord.js escapeMarkdown turns *...* into \*...\* and _ into \_
      expect(sentContent).toContain('\\*evil\\_slug\\*');
      expect(sentContent).not.toContain('*evil_slug*');
    });

    it('collapses multiple notices to a count pointing at /inspect', async () => {
      mockIsBotOwner.mockImplementation((id: string) => id === 'owner-id');
      const mockChannel = createMockTextChannel('channel-4');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-4' });

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        ttsNotices: ['First notice.', 'Second notice.'],
        recipientUserId: 'owner-id',
      });

      const sentContent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      expect(sentContent).toBe('Hello.\n-# Voice: 2 notices · /inspect');
    });
  });

  describe('preset-change notice acknowledgement', () => {
    const ID_1 = '11111111-1111-4111-8111-111111111111';
    const ID_2 = '22222222-2222-4222-8222-222222222222';

    it('acknowledges the exact presetNoticeIds only after every chunk is delivered', async () => {
      const mockChannel = createMockTextChannel('channel-pn-1');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-1' });
      const events: string[] = [];
      mockWebhookManager.sendAsPersonality.mockImplementation(async () => {
        events.push('send');
        return { id: `msg-${events.length}` };
      });
      mockReportPresetNoticesShown.mockImplementation(async () => {
        events.push('ack');
        return true;
      });

      await sender.sendResponse({
        content: 'a'.repeat(2500),
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [{ presetName: 'Shared', changeKind: 'updated' }],
        presetNoticeIds: [ID_1, ID_2],
      });

      expect(mockReportPresetNoticesShown).toHaveBeenCalledTimes(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledWith([ID_1, ID_2]);
      expect(events).toEqual(['send', 'send', 'ack']);
    });

    it('does not acknowledge when presetNoticeIds is empty or absent', async () => {
      const mockChannel = createMockTextChannel('channel-pn-2');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-2' });

      await sender.sendResponse({
        content: 'Hello.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNoticeIds: [],
      });

      expect(mockReportPresetNoticesShown).not.toHaveBeenCalled();
    });

    it('does not acknowledge when the first chunk fails to send', async () => {
      const mockChannel = createMockTextChannel('channel-pn-3');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-3' });
      mockWebhookManager.sendAsPersonality.mockRejectedValueOnce(new Error('discord 503'));

      await expect(
        sender.sendResponse({
          content: 'Hello.',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          presetNotices: [{ presetName: 'Shared', changeKind: 'updated' }],
          presetNoticeIds: [ID_1],
        })
      ).rejects.toThrow('discord 503');

      expect(mockReportPresetNoticesShown).not.toHaveBeenCalled();
    });

    it('does not acknowledge on partial delivery when a later chunk fails', async () => {
      const mockChannel = createMockTextChannel('channel-pn-4');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-4' });
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-1' })
        .mockRejectedValueOnce(new Error('chunk 2 failed'));

      await expect(
        sender.sendResponse({
          content: 'a'.repeat(2500),
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          presetNotices: [{ presetName: 'Shared', changeKind: 'updated' }],
          presetNoticeIds: [ID_1],
        })
      ).rejects.toBeInstanceOf(PartialDeliveryError);

      expect(mockReportPresetNoticesShown).not.toHaveBeenCalled();
    });

    it('(a) shows and acks a notice only on the first of two sequential sends with the same ids', async () => {
      const mockChannel = createMockTextChannel('channel-pn-a');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-a' });
      const secondPersonality: LoadedPersonality = {
        ...mockPersonality,
        id: 'personality-456',
        name: 'SecondBot',
        displayName: 'Second Bot',
        slug: 'secondbot',
      };
      const notice = { presetName: 'Shared', changeKind: 'updated' as const };

      await sender.sendResponse({
        content: 'First reply.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
        presetNoticeIds: [ID_1],
      });
      await sender.sendResponse({
        content: 'Second reply.',
        personality: secondPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
        presetNoticeIds: [ID_1],
      });

      const firstSent = mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string;
      const secondSent = mockWebhookManager.sendAsPersonality.mock.calls[1][2] as string;
      expect(firstSent).toContain('Preset Shared was updated');
      expect(secondSent).not.toContain('Preset Shared was updated');
      expect(mockReportPresetNoticesShown).toHaveBeenCalledTimes(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledWith([ID_1]);
    });

    it('(b) shows the notice on exactly one reply when two sends start without awaiting the first', async () => {
      const mockChannel = createMockTextChannel('channel-pn-b');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-b' });
      const secondPersonality: LoadedPersonality = {
        ...mockPersonality,
        id: 'personality-456',
        name: 'SecondBot',
        displayName: 'Second Bot',
        slug: 'secondbot',
      };
      const resolvers: ((msg: { id: string }) => void)[] = [];
      mockWebhookManager.sendAsPersonality.mockImplementation(
        () =>
          new Promise<{ id: string }>(resolve => {
            resolvers.push(resolve);
          })
      );
      const notice = { presetName: 'Shared', changeKind: 'updated' as const };

      const firstPromise = sender.sendResponse({
        content: 'First concurrent reply.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
        presetNoticeIds: [ID_1],
      });
      const secondPromise = sender.sendResponse({
        content: 'Second concurrent reply.',
        personality: secondPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
        presetNoticeIds: [ID_1],
      });

      // Let both reach sendAsPersonality before resolving either.
      await vi.waitFor(() => {
        expect(resolvers).toHaveLength(2);
      });
      resolvers[1]({ id: 'msg-b-2' });
      resolvers[0]({ id: 'msg-b-1' });
      await Promise.all([firstPromise, secondPromise]);

      const sentContents = mockWebhookManager.sendAsPersonality.mock.calls.map(
        call => call[2] as string
      );
      const withNotice = sentContents.filter(text => text.includes('Preset Shared was updated'));
      expect(withNotice).toHaveLength(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledTimes(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledWith([ID_1]);
    });

    it('(c) releases the claim when the first send fails with no chunk delivered so the second shows and acks it', async () => {
      const mockChannel = createMockTextChannel('channel-pn-c');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-c' });
      const notice = { presetName: 'Shared', changeKind: 'updated' as const };
      mockWebhookManager.sendAsPersonality
        .mockRejectedValueOnce(new Error('discord 503'))
        .mockResolvedValueOnce({ id: 'msg-c-2' });

      await expect(
        sender.sendResponse({
          content: 'Failed first reply.',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          presetNotices: [notice],
          presetNoticeIds: [ID_1],
        })
      ).rejects.toThrow('discord 503');

      await sender.sendResponse({
        content: 'Recovered second reply.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
        presetNoticeIds: [ID_1],
      });

      const secondSent = mockWebhookManager.sendAsPersonality.mock.calls[1][2] as string;
      expect(secondSent).toContain('Preset Shared was updated');
      expect(mockReportPresetNoticesShown).toHaveBeenCalledTimes(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledWith([ID_1]);
    });

    it('(d) releases the claim on partial delivery (last chunk fails) so the second reply shows and acks it', async () => {
      const mockChannel = createMockTextChannel('channel-pn-d');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-d' });
      const notice = { presetName: 'Shared', changeKind: 'updated' as const };
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-d-1' })
        .mockRejectedValueOnce(new Error('chunk 2 failed'))
        .mockResolvedValueOnce({ id: 'msg-d-2' });

      await expect(
        sender.sendResponse({
          content: 'a'.repeat(2500),
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          presetNotices: [notice],
          presetNoticeIds: [ID_1],
        })
      ).rejects.toBeInstanceOf(PartialDeliveryError);

      await sender.sendResponse({
        content: 'Second reply after partial.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
        presetNoticeIds: [ID_1],
      });

      const secondSent = mockWebhookManager.sendAsPersonality.mock.calls[2][2] as string;
      expect(secondSent).toContain('Preset Shared was updated');
      expect(mockReportPresetNoticesShown).toHaveBeenCalledTimes(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledWith([ID_1]);
    });

    it('renders presetNotices without claiming or acking when presetNoticeIds is absent', async () => {
      const mockChannel = createMockTextChannel('channel-pn-noids');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-pn-noids' });
      const notice = { presetName: 'Shared', changeKind: 'updated' as const };

      await sender.sendResponse({
        content: 'First without ids.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
      });
      await sender.sendResponse({
        content: 'Second without ids.',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        presetNotices: [notice],
      });

      expect(mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string).toContain(
        'Preset Shared was updated'
      );
      expect(mockWebhookManager.sendAsPersonality.mock.calls[1][2] as string).toContain(
        'Preset Shared was updated'
      );
      expect(mockReportPresetNoticesShown).not.toHaveBeenCalled();
    });
  });

  describe('sendResponse - mode-ended notices', () => {
    const ENDED_AT = '2026-12-27T12:00:00.000Z';
    const ENDED_UNIX = Math.floor(Date.parse(ENDED_AT) / 1000);
    const CHAR_MARKER = {
      target: '550e8400-e29b-41d4-a716-446655440002',
      switchName: 'incognito' as const,
      endsAt: ENDED_AT,
    };
    const ALL_MARKER = {
      target: 'all',
      switchName: 'incognito' as const,
      endsAt: ENDED_AT,
    };
    const makeNotice = (
      overrides: Partial<{
        scope: 'character' | 'all';
        ackMarkers: (typeof CHAR_MARKER)[];
      }> = {}
    ) => ({
      endedMode: 'incognito' as const,
      remainingMode: 'normal' as const,
      scope: overrides.scope ?? ('character' as const),
      endedAt: ENDED_AT,
      ackMarkers: overrides.ackMarkers ?? [CHAR_MARKER],
    });

    it('renders the approved line even when footerStyle is off and acks only after all chunks succeed', async () => {
      const mockChannel = createMockTextChannel('channel-me-1');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-me-1' });
      let resolveChunk2!: (value: { id: string }) => void;
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'me-1' })
        .mockImplementationOnce(
          () =>
            new Promise<{ id: string }>(resolve => {
              resolveChunk2 = resolve;
            })
        );

      const sendPromise = sender.sendResponse({
        content: 'a'.repeat(2500),
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        recipientUserId: 'user-me-1',
        footerStyle: 'off',
        modelUsed: 'vendor/model-a',
        endedMode: makeNotice(),
      });

      await vi.waitFor(() => {
        expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(2);
      });
      expect(mockReportModeEndedShown).not.toHaveBeenCalled();

      resolveChunk2({ id: 'me-2' });
      await sendPromise;

      const lastChunk = mockWebhookManager.sendAsPersonality.mock.calls[1][2] as string;
      expect(lastChunk).toContain(
        `-# 👻 Incognito for Test Bot ended <t:${ENDED_UNIX}:R>. From this reply on, chats are remembered again.`
      );
      expect(lastChunk).not.toContain('vendor/model-a');
      expect(mockReportModeEndedShown).toHaveBeenCalledTimes(1);
      expect(mockReportModeEndedShown).toHaveBeenCalledWith('user-me-1', [CHAR_MARKER]);
    });

    it('releases claim and skips ack on first-chunk failure and PartialDeliveryError', async () => {
      const mockChannel = createMockTextChannel('channel-me-fail');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-me-fail' });
      const notice = makeNotice();

      mockWebhookManager.sendAsPersonality
        .mockRejectedValueOnce(new Error('discord 503'))
        .mockResolvedValueOnce({ id: 'me-p-1' })
        .mockRejectedValueOnce(new Error('chunk 2 failed'))
        .mockResolvedValueOnce({ id: 'me-ok' });

      await expect(
        sender.sendResponse({
          content: 'first fail',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          recipientUserId: 'user-me-fail',
          endedMode: notice,
        })
      ).rejects.toThrow('discord 503');
      expect(mockReportModeEndedShown).not.toHaveBeenCalled();

      await expect(
        sender.sendResponse({
          content: 'a'.repeat(2500),
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          recipientUserId: 'user-me-fail',
          endedMode: notice,
        })
      ).rejects.toBeInstanceOf(PartialDeliveryError);
      expect(mockReportModeEndedShown).not.toHaveBeenCalled();

      await sender.sendResponse({
        content: 'recovered',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        recipientUserId: 'user-me-fail',
        endedMode: notice,
      });

      expect(mockWebhookManager.sendAsPersonality.mock.calls[3][2] as string).toContain(
        'Incognito for Test Bot ended'
      );
      expect(mockReportModeEndedShown).toHaveBeenCalledTimes(1);
      expect(mockReportModeEndedShown).toHaveBeenCalledWith('user-me-fail', [CHAR_MARKER]);
    });

    it('claims shared all-scope markers once across concurrent replies while claiming distinct char markers independently', async () => {
      const mockChannel = createMockTextChannel('channel-me-conc');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-me-conc' });
      const allNotice = makeNotice({ scope: 'all', ackMarkers: [ALL_MARKER] });
      const otherCharMarker = {
        target: '660e8400-e29b-41d4-a716-446655440099',
        switchName: 'incognito' as const,
        endsAt: ENDED_AT,
      };
      mockWebhookManager.sendAsPersonality.mockResolvedValue({ id: 'me-c' });

      await Promise.all([
        sender.sendResponse({
          content: 'Reply A',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          recipientUserId: 'user-me-conc',
          endedMode: allNotice,
        }),
        sender.sendResponse({
          content: 'Reply B',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          recipientUserId: 'user-me-conc',
          endedMode: allNotice,
        }),
        sender.sendResponse({
          content: 'Reply C (distinct char)',
          personality: mockPersonality,
          ...senderTargetFrom(mockMessage),
          recipientUserId: 'user-me-conc',
          endedMode: makeNotice({ scope: 'character', ackMarkers: [otherCharMarker] }),
        }),
      ]);

      const sent = mockWebhookManager.sendAsPersonality.mock.calls.map(call => call[2] as string);
      expect(sent.filter(text => text.includes('Incognito for all characters ended'))).toHaveLength(
        1
      );
      expect(sent.filter(text => text.includes('Incognito for Test Bot ended'))).toHaveLength(1);
      expect(mockReportModeEndedShown).toHaveBeenCalledTimes(2);
    });

    it('skips rendering and acking when recipientUserId is missing or empty', async () => {
      const mockChannel = createMockTextChannel('channel-me-nouser');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-me-nouser' });
      mockWebhookManager.sendAsPersonality.mockResolvedValue({ id: 'me-nu' });

      await sender.sendResponse({
        content: 'No recipient',
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
        recipientUserId: '',
        endedMode: makeNotice(),
      });

      expect(mockWebhookManager.sendAsPersonality.mock.calls[0][2] as string).not.toContain(
        'Incognito for'
      );
      expect(mockReportModeEndedShown).not.toHaveBeenCalled();
    });
  });

  describe('long bracketed replies across 2,000-character chunks', () => {
    it('delivers a >2,000-character bracketed reply via webhook in <=2,000 chunks with every link intact inside its brackets', async () => {
      const actualDiscord = await vi.importActual<
        typeof import('@tzurot/common-types/utils/discord')
      >('@tzurot/common-types/utils/discord');
      vi.mocked(splitMessage).mockImplementationOnce(actualDiscord.splitMessage);

      const mockChannel = createMockTextChannel('channel-links');
      const mockMessage = createMockMessage(mockChannel, { id: 'guild-links' });
      mockWebhookManager.sendAsPersonality
        .mockResolvedValueOnce({ id: 'msg-l1' })
        .mockResolvedValueOnce({ id: 'msg-l2' });

      const boundaryLink = '<https://boundary.example/path/that/crosses/2000>';
      const trailingLink = '<https://second-chunk.example/end>';
      // Place boundaryLink right across the 2,000-char mark.
      const content = `${'word '.repeat(397)}${boundaryLink} ${'more '.repeat(40)}${trailingLink}`;
      expect(content.length).toBeGreaterThan(2000);

      await sender.sendResponse({
        content,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      const sentChunks = mockWebhookManager.sendAsPersonality.mock.calls.map(
        call => call[2] as string
      );
      expect(sentChunks.length).toBeGreaterThan(1);
      for (const chunkText of sentChunks) {
        expect(chunkText.length).toBeLessThanOrEqual(2000);
        expect(extractBareLinks(chunkText)).toEqual([]);
      }
      expect(sentChunks.some(c => c.includes(boundaryLink))).toBe(true);
      expect(sentChunks.some(c => c.includes(trailingLink))).toBe(true);
    });

    it('delivers a >2,000-character bracketed reply via DM in <=2,000 chunks with every link intact inside its brackets', async () => {
      const actualDiscord = await vi.importActual<
        typeof import('@tzurot/common-types/utils/discord')
      >('@tzurot/common-types/utils/discord');
      vi.mocked(splitMessage).mockImplementationOnce(actualDiscord.splitMessage);

      const mockChannel = createMockTextChannel('dm-links');
      const mockMessage = createMockMessage(mockChannel, null);
      const sendMock = mockChannel.send as ReturnType<typeof vi.fn>;
      sendMock.mockResolvedValueOnce({ id: 'dm-l1' }).mockResolvedValueOnce({ id: 'dm-l2' });

      const boundaryLink = '<https://dm-boundary.example/path/that/crosses/2000>';
      const trailingLink = '<https://dm-second.example/end>';
      // Account for `**Test Bot:** ` (14 chars) so boundaryLink straddles 2,000.
      const content = `${'word '.repeat(394)}${boundaryLink} ${'more '.repeat(40)}${trailingLink}`;
      expect(content.length).toBeGreaterThan(2000);

      await sender.sendResponse({
        content,
        personality: mockPersonality,
        ...senderTargetFrom(mockMessage),
      });

      const sentChunks = sendMock.mock.calls.map(call => (call[0] as { content: string }).content);
      expect(sentChunks.length).toBeGreaterThan(1);
      for (const chunkText of sentChunks) {
        expect(chunkText.length).toBeLessThanOrEqual(2000);
        expect(extractBareLinks(chunkText)).toEqual([]);
      }
      expect(sentChunks.some(c => c.includes(boundaryLink))).toBe(true);
      expect(sentChunks.some(c => c.includes(trailingLink))).toBe(true);
    });
  });
});

// Centralises the TypingChannel cast; a future narrowing surfaces one type error, not per-test.
function senderTargetFrom(message: Message): {
  channel: TypingChannel;
  guildId: string | null;
  clientId: string | undefined;
} {
  return {
    // Cast safe: mock channel built via Object.create(TextChannel.prototype).
    channel: message.channel as TypingChannel,
    guildId: message.guild?.id ?? null,
    clientId: message.client.user?.id,
  };
}

// Helper functions for creating type-safe mocks
function createMockTextChannel(id: string) {
  const mockChannel = Object.create(TextChannel.prototype);
  mockChannel.id = id;
  mockChannel.send = vi.fn(); // For DM responses (message.channel.send)
  return mockChannel;
}

function createMockThreadChannel(id: string) {
  const mockChannel = Object.create(ThreadChannel.prototype);
  mockChannel.id = id;
  return mockChannel;
}

function createMockMessage(channel: unknown, guild: { id: string } | null): Message<boolean> {
  return {
    channel,
    guild,
    reply: vi.fn(),
    // Bot's identity is read from `message.client.user.id` to embed the
    // bot's clientId into the TTS attachment filename. discord.js always
    // populates this in production; the mock mirrors that.
    client: { user: { id: 'mock-bot-client-id' } },
  } as unknown as Message<boolean>;
}
