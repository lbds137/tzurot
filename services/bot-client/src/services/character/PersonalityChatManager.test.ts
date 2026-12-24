/**
 * PersonalityChatManager Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PersonalityChatManager } from './PersonalityChatManager.js';
import type { Message } from 'discord.js';
import { ChannelType } from 'discord.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The module logger is the hoisted mock, so the shared-reply mode warning can be asserted.
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

// Mock NSFW verification — defaults to allow-through
vi.mock('../../utils/nsfwVerification.js', () => ({
  handleNsfwVerification: vi.fn().mockResolvedValue({ allowed: true, wasNewVerification: false }),
  sendVerificationConfirmation: vi.fn().mockResolvedValue(undefined),
  isNsfwChannel: vi.fn().mockReturnValue(false),
  isDMChannel: vi.fn().mockReturnValue(false),
  checkNsfwVerification: vi
    .fn()
    .mockResolvedValue({ kind: 'ok', value: { nsfwVerified: true, nsfwVerifiedAt: null } }),
}));

// Stub the resolveUserLlmConfig method on userClient; defaults to LlmConfig defaults.
const mockResolveUserLlmConfig = vi.fn().mockResolvedValue({
  ok: true,
  data: {
    config: {
      model: 'test-model',
      provider: 'openrouter',
      maxMessages: 50,
      maxAge: null,
      maxImages: 10,
    },
    source: 'personality',
  },
});

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsForUser: vi.fn(() => ({
    userClient: {
      actor: 'user-123',
      resolveUserLlmConfig: mockResolveUserLlmConfig,
    },
    ownerClient: { actor: 'mock-owner' },
  })),
}));

vi.mock('../../utils/gatewayServiceCalls.js', () => ({
  generate: vi.fn(),
}));

import * as nsfwVerification from '../../utils/nsfwVerification.js';
import { generate } from '../../utils/gatewayServiceCalls.js';

describe('PersonalityChatManager', () => {
  let manager: PersonalityChatManager;
  let mockContextBuilder: { buildContext: ReturnType<typeof vi.fn> };
  let mockPersistence: { saveUserMessage: ReturnType<typeof vi.fn> };
  let mockDenylistCache: {
    isPersonalityDenied: ReturnType<typeof vi.fn>;
    isPersonalityMuted: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(generate).mockResolvedValue({
      jobId: 'job-123',
      requestId: 'req-123',
      duplicate: false,
    });
    mockContextBuilder = {
      buildContext: vi.fn().mockResolvedValue({
        context: {
          attachments: [],
          referencedMessages: [],
          conversationHistory: [],
        },
        personaId: 'persona-123',
        messageContent: 'Hello AI',
        referencedMessages: [],
        conversationHistory: [],
      }),
    };
    mockPersistence = { saveUserMessage: vi.fn().mockResolvedValue(undefined) };
    mockDenylistCache = {
      isPersonalityDenied: vi.fn().mockReturnValue(false),
      isPersonalityMuted: vi.fn().mockReturnValue(false),
    };

    manager = new PersonalityChatManager({
      contextBuilder: mockContextBuilder as any,
      persistence: mockPersistence as any,
      denylistCache: mockDenylistCache as any,
    });
  });

  describe('submitChatJob - happy path', () => {
    it('submits the job and returns a tracking context', async () => {
      const message = createMockMessage();
      const personality = createMockPersonality();

      const result = await manager.submitChatJob({
        message,
        personality,
        content: 'Hello AI',
      });

      expect(result.kind).toBe('submitted');
      if (result.kind !== 'submitted') return;

      expect(result.jobId).toBe('job-123');
      expect(result.trackingContext.kind).toBe('message');
      expect(result.trackingContext.message).toBe(message);
      expect(result.trackingContext.personality).toBe(personality);
      expect(result.trackingContext.personaId).toBe('persona-123');
      expect(result.trackingContext.userMessageContent).toBe('Hello AI');
      expect(result.trackingContext.guildId).toBe('test-guild');
      expect(result.trackingContext.clientId).toBe('bot-123');
      expect(result.trackingContext.channel).toBe(message.channel);

      expect(vi.mocked(generate)).toHaveBeenCalledWith(
        personality,
        expect.objectContaining({
          triggerMessageId: 'message-123',
        })
      );
      expect(mockPersistence.saveUserMessage).toHaveBeenCalled();
    });

    it('propagates isAutoResponse onto the tracking context', async () => {
      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
        isAutoResponse: true,
      });

      expect(result.kind).toBe('submitted');
      if (result.kind !== 'submitted') return;
      expect(result.trackingContext.isAutoResponse).toBe(true);
    });

    it('returns duplicate when the gateway reports a deduplicated job', async () => {
      vi.mocked(generate).mockResolvedValueOnce({
        jobId: 'job-existing',
        requestId: 'req-existing',
        duplicate: true,
      });

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hello AI',
      });

      expect(result).toEqual({ kind: 'duplicate', jobId: 'job-existing' });
    });
  });

  describe('submitChatJob - gates', () => {
    it('returns denylisted when user+personality is denied', async () => {
      mockDenylistCache.isPersonalityDenied.mockReturnValueOnce(true);

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(result.kind).toBe('denied');
      if (result.kind !== 'denied') return;
      expect(result.reason).toBe('denylisted');
      // BLOCK-mode denial is overt: silent must be false so callers may post
      // the unavailable notice.
      expect(result.silent).toBe(false);
      expect(vi.mocked(generate)).not.toHaveBeenCalled();
    });

    it('marks a MUTE-mode denial silent — no caller may acknowledge it', async () => {
      mockDenylistCache.isPersonalityDenied.mockReturnValueOnce(true);
      mockDenylistCache.isPersonalityMuted.mockReturnValueOnce(true);

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(result.kind).toBe('denied');
      if (result.kind !== 'denied') return;
      expect(result.silent).toBe(true);
    });

    it('returns nsfw-blocked when verification disallows', async () => {
      vi.mocked(nsfwVerification.handleNsfwVerification).mockResolvedValueOnce({
        allowed: false,
        wasNewVerification: false,
      });

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(result.kind).toBe('denied');
      if (result.kind !== 'denied') return;
      expect(result.reason).toBe('nsfw-blocked');
    });

    it('sends a confirmation when wasNewVerification is true', async () => {
      vi.mocked(nsfwVerification.handleNsfwVerification).mockResolvedValueOnce({
        allowed: true,
        wasNewVerification: true,
      });

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(nsfwVerification.sendVerificationConfirmation).toHaveBeenCalledTimes(1);
    });

    it('returns unsupported-channel for non-typing channels', async () => {
      const message = createMockMessage();
      // Override channel type to a non-typing channel (e.g., voice)
      (message.channel as any).type = ChannelType.GuildVoice;

      const result = await manager.submitChatJob({
        message,
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(result.kind).toBe('denied');
      if (result.kind !== 'denied') return;
      expect(result.reason).toBe('unsupported-channel');
      expect(vi.mocked(generate)).not.toHaveBeenCalled();
    });
  });

  describe('submitChatJob - config resolve fallback', () => {
    it('falls back to personality defaults on resolve failure', async () => {
      mockResolveUserLlmConfig.mockResolvedValueOnce({
        ok: false,
        error: 'resolve unavailable',
      } as never);

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      // Still submits — the manager degrades gracefully on a resolve failure
      // and uses personality defaults rather than aborting the request.
      expect(result.kind).toBe('submitted');
      expect(mockContextBuilder.buildContext).toHaveBeenCalled();
    });
  });

  describe('submitChatJob - extended context', () => {
    it('passes extended context settings from resolved config to buildContext', async () => {
      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(mockContextBuilder.buildContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'Hi',
        expect.objectContaining({
          extendedContext: {
            maxMessages: 50,
            maxAge: null,
            maxImages: 10,
            sources: {
              maxMessages: 'personality',
              maxAge: 'personality',
              maxImages: 'personality',
            },
          },
          botUserId: 'bot-123',
        })
      );
    });

    it('prefers cascade overrides over LlmConfig values', async () => {
      mockResolveUserLlmConfig.mockResolvedValueOnce({
        ok: true,
        data: {
          config: { model: 'm', maxMessages: 50, maxAge: null, maxImages: 10 },
          source: 'user-personality',
          overrides: {
            maxMessages: 200,
            maxAge: 7,
            maxImages: 5,
            sources: {
              maxMessages: 'user-personality',
              maxAge: 'channel',
              maxImages: 'user-default',
            },
          },
        },
      } as never);

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(mockContextBuilder.buildContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          extendedContext: {
            maxMessages: 200,
            maxAge: 7,
            maxImages: 5,
            sources: {
              maxMessages: 'user-personality',
              maxAge: 'channel',
              maxImages: 'user-default',
            },
          },
        })
      );
    });

    it('passes channelId to the resolve-config gateway call', async () => {
      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(mockResolveUserLlmConfig).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: 'channel-123' })
      );
    });
  });

  describe('submitChatJob - persistence', () => {
    it('saves the user message with attachments (references are worker-derived, not persisted here)', async () => {
      const attachments = [
        { url: 'https://x/y.png', contentType: 'image/png', name: 'y.png', size: 100 },
      ];

      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: { attachments, referencedMessages: [], conversationHistory: [] },
        personaId: 'persona-1',
        messageContent: 'Hi',
        referencedMessages: [{ referenceNumber: 1, content: 'prev' }],
        conversationHistory: [],
      });

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      // Attachments are persisted; references are NOT — the worker re-derives
      // them from `rawReferencedMessages` in the envelope.
      const call = mockPersistence.saveUserMessage.mock.calls[0][0];
      expect(call).toMatchObject({ attachments });
      expect(call.referencedMessages).toBeUndefined();
    });

    it('passes the triggerMessage from buildContext to saveUserMessage', async () => {
      const originalMessage = createMockMessage();
      const triggerMessage = {
        ...createMockMessage(),
        embeds: [{ toJSON: () => ({ title: 'Unfurled' }) }],
      } as unknown as Message;

      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: { attachments: [], referencedMessages: [], conversationHistory: [] },
        personaId: 'persona-1',
        messageContent: 'https://x.com/post',
        triggerMessage,
      });

      await manager.submitChatJob({
        message: originalMessage,
        personality: createMockPersonality(),
        content: 'https://x.com/post',
      });

      expect(mockPersistence.saveUserMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message: triggerMessage,
        })
      );
      expect(mockPersistence.saveUserMessage.mock.calls[0][0].message).not.toBe(originalMessage);
    });

    it('passes triggerEmbedsXml from buildContext to saveUserMessage as embedsXml', async () => {
      const triggerMessage = createMockMessage();
      const triggerEmbedsXml = ['<embed>\n<title>Unfurled</title>\n</embed>'];

      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: { attachments: [], referencedMessages: [], conversationHistory: [] },
        personaId: 'persona-1',
        messageContent: 'https://x.com/post',
        triggerMessage,
        triggerEmbedsXml,
      });

      await manager.submitChatJob({
        message: triggerMessage,
        personality: createMockPersonality(),
        content: 'https://x.com/post',
      });

      expect(mockPersistence.saveUserMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          embedsXml: triggerEmbedsXml,
        })
      );
      expect(mockPersistence.saveUserMessage.mock.calls[0][0].embedsXml).toBe(triggerEmbedsXml);
    });

    it('continues to generate when the trigger-message persist fails (non-fatal)', async () => {
      // A transient gateway/DB timeout persisting the trigger message must NOT
      // block generation — the user still gets a response; only the history row
      // is lost. Regression guard for the "something's slow, try again" dead-end.
      mockPersistence.saveUserMessage.mockRejectedValueOnce(
        new Error('User-message persist failed via gateway: 500 Query read timeout')
      );

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(result.kind).toBe('submitted');
      expect(vi.mocked(generate)).toHaveBeenCalled();
    });

    it('skips saveUserMessage when skipUserMessageSave is true and forwards non-empty skippedMessages to generate', async () => {
      const personality = createMockPersonality();
      const skipped = [
        { messageId: 'msg-skip-1', authorId: 'user-1' },
        { messageId: 'msg-skip-2', authorId: 'user-2' },
      ];

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality,
        content: 'Survivor',
        skipUserMessageSave: true,
        skippedMessages: skipped,
      });

      expect(result.kind).toBe('submitted');
      expect(mockPersistence.saveUserMessage).not.toHaveBeenCalled();
      expect(vi.mocked(generate)).toHaveBeenCalledWith(
        personality,
        expect.objectContaining({
          triggerMessageId: 'message-123',
          skippedMessages: skipped,
        })
      );
    });

    it('omits skippedMessages from the generate payload when the array is empty', async () => {
      const personality = createMockPersonality();

      await manager.submitChatJob({
        message: createMockMessage(),
        personality,
        content: 'Survivor without skips',
        skipUserMessageSave: true,
        skippedMessages: [],
      });

      const passedContext = vi.mocked(generate).mock.calls[0]?.[1];
      expect(passedContext?.skippedMessages).toBeUndefined();
    });

    it('runs a shared reply under the merged skipped mode, and saves the trigger row under its own mode', async () => {
      const own = { usesPast: true, leavesTrace: true, knowsYou: true };
      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: {
          attachments: [],
          referencedMessages: [],
          conversationHistory: [],
          turnMode: own,
        },
        personaId: 'persona-123',
        messageContent: 'Survivor',
        referencedMessages: [],
        conversationHistory: [],
      });
      const personality = createMockPersonality();

      const result = await manager.submitChatJob({
        message: createMockMessage(),
        personality,
        content: 'Survivor',
        skippedMessages: [
          {
            messageId: 'msg-skip-1',
            authorId: 'user-2',
            turnMode: { usesPast: false, leavesTrace: true, knowsYou: false },
          },
        ],
      });

      const merged = { usesPast: false, leavesTrace: true, knowsYou: true };
      expect(mockPersistence.saveUserMessage).toHaveBeenCalledWith(
        expect.objectContaining({ turnMode: own })
      );
      expect(vi.mocked(generate)).toHaveBeenCalledWith(
        personality,
        expect.objectContaining({ turnMode: merged })
      );
      expect(result.kind).toBe('submitted');
      if (result.kind === 'submitted') {
        expect(result.trackingContext.turnMode).toEqual(merged);
      }
    });

    it('leaves the job mode absent when the reply has no skipped messages and no mode', async () => {
      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Solo',
        skipUserMessageSave: true,
      });

      const passedContext = vi.mocked(generate).mock.calls[0]?.[1];
      expect(passedContext).not.toHaveProperty('turnMode');
    });

    it('filters skippedTriggerMessageIds on the returned job context to same-author skipped messages only', async () => {
      const personality = createMockPersonality();
      const message = createMockMessage();
      const skipped = [
        { messageId: 'msg-same-1', authorId: message.author.id },
        { messageId: 'msg-other-1', authorId: 'different-author-999' },
        { messageId: 'msg-same-2', authorId: message.author.id },
      ];

      const result = await manager.submitChatJob({
        message,
        personality,
        content: 'Survivor',
        skipUserMessageSave: true,
        skippedMessages: skipped,
      });

      expect(result.kind).toBe('submitted');
      if (result.kind === 'submitted') {
        expect(result.trackingContext.skippedTriggerMessageIds).toEqual([
          'msg-same-1',
          'msg-same-2',
        ]);
      }
    });

    it('omits skippedTriggerMessageIds when all skipped messages belong to other authors', async () => {
      const personality = createMockPersonality();
      const message = createMockMessage();

      const result = await manager.submitChatJob({
        message,
        personality,
        content: 'Survivor',
        skipUserMessageSave: true,
        skippedMessages: [{ messageId: 'msg-other-1', authorId: 'different-author-999' }],
      });

      expect(result.kind).toBe('submitted');
      if (result.kind === 'submitted') {
        expect(result.trackingContext.skippedTriggerMessageIds).toBeUndefined();
      }
    });

    it('saveUserMessage persists the user row without calling generate and honors denial gates', async () => {
      const message = createMockMessage();
      const personality = createMockPersonality();

      const saved = await manager.saveUserMessage({
        message,
        personality,
        content: 'Held trigger',
      });

      expect(saved).toEqual({ kind: 'saved' });
      expect(mockPersistence.saveUserMessage).toHaveBeenCalledTimes(1);
      expect(vi.mocked(generate)).not.toHaveBeenCalled();

      mockPersistence.saveUserMessage.mockClear();
      mockDenylistCache.isPersonalityDenied.mockReturnValueOnce(true);

      const denied = await manager.saveUserMessage({
        message,
        personality,
        content: 'Denied held trigger',
      });

      expect(denied.kind).toBe('denied');
      expect(mockPersistence.saveUserMessage).not.toHaveBeenCalled();
    });

    it('passes the exact same row fields to persistence.saveUserMessage on the hold-time saveUserMessage path as on the normal submitChatJob persist path', async () => {
      const originalMessage = createMockMessage();
      const triggerMessage = {
        ...createMockMessage(),
        id: 'message-unfurled',
      } as unknown as Message;
      const personality = createMockPersonality();
      const attachments = [
        { url: 'https://x/voice.ogg', contentType: 'audio/ogg', name: 'voice.ogg', size: 42 },
      ];
      const triggerEmbedsXml = ['<embed>\n<title>Shared Row</title>\n</embed>'];
      const buildOutput = {
        context: { attachments, referencedMessages: [], conversationHistory: [] },
        personaId: 'persona-parity',
        messageContent: 'Parity content',
        triggerMessage,
        triggerEmbedsXml,
        referencedMessages: [],
        conversationHistory: [],
      };

      mockContextBuilder.buildContext
        .mockResolvedValueOnce(buildOutput)
        .mockResolvedValueOnce(buildOutput);

      const holdResult = await manager.saveUserMessage({
        message: originalMessage,
        personality,
        content: 'Parity content',
      });
      const submitResult = await manager.submitChatJob({
        message: originalMessage,
        personality,
        content: 'Parity content',
      });

      expect(holdResult).toEqual({ kind: 'saved' });
      expect(submitResult.kind).toBe('submitted');
      expect(mockPersistence.saveUserMessage).toHaveBeenCalledTimes(2);

      const expectedRow = {
        message: triggerMessage,
        personality,
        personaId: 'persona-parity',
        messageContent: 'Parity content',
        attachments,
        embedsXml: triggerEmbedsXml,
      };
      expect(mockPersistence.saveUserMessage).toHaveBeenNthCalledWith(1, expectedRow);
      expect(mockPersistence.saveUserMessage).toHaveBeenNthCalledWith(2, expectedRow);
      expect(mockPersistence.saveUserMessage.mock.calls[0][0]).toEqual(
        mockPersistence.saveUserMessage.mock.calls[1][0]
      );
    });
  });

  describe('turn mode', () => {
    const arrivalMode = { usesPast: false, leavesTrace: true, knowsYou: true };

    function builtContext(context: Record<string, unknown>) {
      return {
        context: { attachments: [], ...context },
        personaId: 'persona-123',
        messageContent: 'Hello AI',
      };
    }

    it('saveUserMessage returns the mode the context was built with', async () => {
      mockContextBuilder.buildContext.mockResolvedValueOnce(
        builtContext({ turnMode: arrivalMode })
      );

      const saved = await manager.saveUserMessage({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Held trigger',
      });

      expect(saved).toEqual({ kind: 'saved', turnMode: arrivalMode });
    });

    it('submitChatJob hands its turnMode to the context builder', async () => {
      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hello AI',
        turnMode: arrivalMode,
      });

      expect(mockContextBuilder.buildContext.mock.calls[0][3]).toMatchObject({
        turnMode: arrivalMode,
      });
    });

    it('submitChatJob sends no turnMode option when it has none', async () => {
      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hello AI',
      });

      expect(mockContextBuilder.buildContext.mock.calls[0][3]).not.toHaveProperty('turnMode');
    });
  });

  describe('shared reply with a turn that has no privacy mode', () => {
    const allOn = { usesPast: true, leavesTrace: true, knowsYou: true };
    const skippedWith = (messageId: string, turnMode?: typeof allOn) => ({
      messageId,
      authorId: `author-${messageId}`,
      ...(turnMode !== undefined && { turnMode }),
    });

    beforeEach(() => {
      mockLogger.warn.mockClear();
    });

    it('stays silent when the survivor and every skipped entry carry a mode', async () => {
      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: { attachments: [], turnMode: allOn },
        personaId: 'persona-123',
        messageContent: 'Hello AI',
      });

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Survivor',
        skipUserMessageSave: true,
        skippedMessages: [skippedWith('msg-skip-1', allOn)],
      });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('warns naming the skipped entry that has no mode', async () => {
      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: { attachments: [], turnMode: allOn },
        personaId: 'persona-123',
        messageContent: 'Hello AI',
      });

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Survivor',
        skipUserMessageSave: true,
        skippedMessages: [skippedWith('msg-skip-1', allOn), skippedWith('msg-skip-2')],
      });

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'message-123',
          skippedMessageIds: ['msg-skip-2'],
          survivorModeUnknown: false,
        }),
        'Shared reply merges a turn with no privacy mode'
      );
    });

    it('warns that the survivor has no mode when the built context carries none', async () => {
      mockContextBuilder.buildContext.mockResolvedValueOnce({
        context: { attachments: [] },
        personaId: 'persona-123',
        messageContent: 'Hello AI',
      });

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Survivor',
        skipUserMessageSave: true,
        skippedMessages: [skippedWith('msg-skip-1', allOn)],
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ skippedMessageIds: [], survivorModeUnknown: true }),
        'Shared reply merges a turn with no privacy mode'
      );
    });
  });

  describe('submitChatJob - routing context failure', () => {
    it('rejects with the build error and submits nothing when the routing context cannot be resolved', async () => {
      mockContextBuilder.buildContext.mockRejectedValueOnce(
        new Error('Failed to resolve routing context (status 503): x')
      );

      await expect(
        manager.submitChatJob({
          message: createMockMessage(),
          personality: createMockPersonality(),
          content: 'Hello AI',
        })
      ).rejects.toThrow('Failed to resolve routing context (status 503): x');

      expect(vi.mocked(generate)).not.toHaveBeenCalled();
      expect(mockPersistence.saveUserMessage).not.toHaveBeenCalled();
    });
  });

  describe('submitChatJob - NSFW edge cases', () => {
    it('does not send confirmation when wasNewVerification is false', async () => {
      vi.mocked(nsfwVerification.handleNsfwVerification).mockResolvedValueOnce({
        allowed: true,
        wasNewVerification: false,
      });

      await manager.submitChatJob({
        message: createMockMessage(),
        personality: createMockPersonality(),
        content: 'Hi',
      });

      expect(nsfwVerification.sendVerificationConfirmation).not.toHaveBeenCalled();
    });
  });
});

function createMockMessage(): Message {
  return {
    id: 'message-123',
    guildId: 'test-guild',
    author: {
      id: 'user-123',
      username: 'testuser',
      globalName: 'Test User',
      bot: false,
    },
    channel: {
      id: 'channel-123',
      type: ChannelType.GuildText,
    },
    client: {
      user: { id: 'bot-123' },
    },
    reply: vi.fn().mockResolvedValue({ id: 'reply-123' }),
  } as unknown as Message;
}

function createMockPersonality(): LoadedPersonality {
  return {
    id: 'personality-123',
    name: 'test-bot',
    displayName: 'Test Bot',
    slug: 'test-bot',
    systemPrompt: 'You are a test bot',
    voiceEnabled: false,
    model: 'test-model',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 1000,
  } as unknown as LoadedPersonality;
}
