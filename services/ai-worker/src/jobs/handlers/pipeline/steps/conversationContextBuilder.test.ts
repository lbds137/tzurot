/**
 * Tests for Conversation Context Builder
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildConversationContext } from './conversationContextBuilder.js';
import { AttachmentType } from '@tzurot/common-types/constants/media';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import type { PreparedContext, PreprocessingResults } from '../types.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The module logger is the hoisted mock, so the no-mode error can be asserted.
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

/** Correlation id the job payload carries alongside (not inside) its context. */
const TEST_REQUEST_ID = 'req-test-0001';

function createMinimalJobContext(): LLMGenerationJobData['context'] {
  return {
    kind: 'envelope',
    userId: 'user-123',
    userName: 'TestUser',
    channelId: 'channel-456',
  };
}

function createMinimalPreparedContext(): PreparedContext {
  return {
    rawConversationHistory: [],
    participants: [],
  };
}

describe('buildConversationContext', () => {
  it('should map job context and prepared context to ConversationContext', () => {
    const jobContext = createMinimalJobContext();
    const rawHistory = [{ role: MessageRole.User, content: 'Hello' }];
    const prepared: PreparedContext = {
      ...createMinimalPreparedContext(),
      rawConversationHistory: rawHistory,
    };

    const result = buildConversationContext(jobContext, prepared, undefined, TEST_REQUEST_ID);

    expect(result.userId).toBe('user-123');
    expect(result.userName).toBe('TestUser');
    expect(result.channelId).toBe('channel-456');
    expect(result.rawConversationHistory).toBe(rawHistory);
    expect(result.preprocessedAttachments).toBeUndefined();
  });

  it('forwards triggerMessageId from the job context (source-turn linkage seam)', () => {
    // Dropping this one-line hop silently empties messageIds on every captured
    // memory and kills deletion propagation — the exact forwarded-field class
    // rule 7 exists for.
    const jobContext = { ...createMinimalJobContext(), triggerMessageId: '810000000000000042' };
    const prepared = createMinimalPreparedContext();

    const result = buildConversationContext(jobContext, prepared, undefined, TEST_REQUEST_ID);

    expect(result.triggerMessageId).toBe('810000000000000042');
  });

  it('forwards the reroll marker, skipMemoryWrite included (session-incognito reroll seam)', () => {
    const reroll = {
      rowId: 'row-1',
      attemptId: 'attempt-1',
      payerUserId: 'operator-999',
      skipMemoryWrite: true,
    };
    const jobContext = { ...createMinimalJobContext(), reroll };

    const result = buildConversationContext(
      jobContext,
      createMinimalPreparedContext(),
      undefined,
      TEST_REQUEST_ID
    );

    expect(result.reroll).toEqual(reroll);
  });

  it('forwards the job turnMode', () => {
    const turnMode = { usesPast: false, leavesTrace: true, knowsYou: true };
    const jobContext = { ...createMinimalJobContext(), turnMode };

    const result = buildConversationContext(
      jobContext,
      createMinimalPreparedContext(),
      undefined,
      TEST_REQUEST_ID
    );

    expect(result.turnMode).toEqual(turnMode);
  });

  it('forwards skippedMessages from the job context for coalesced activation turns', () => {
    const skippedMessages = [
      { messageId: '810000000000000010', authorId: 'user-a' },
      { messageId: '810000000000000011', authorId: 'user-b' },
    ];
    const jobContext = { ...createMinimalJobContext(), skippedMessages };
    const prepared = createMinimalPreparedContext();

    const result = buildConversationContext(jobContext, prepared, undefined, TEST_REQUEST_ID);

    expect(result.skippedMessages).toEqual(skippedMessages);
  });

  it('forwards rawAssemblyInputs.rawMessageEmbedsXml as triggerEmbedsXml', () => {
    const embeds = ['<embed type="rich"><title>Unfurled</title></embed>'];
    const jobContext = {
      ...createMinimalJobContext(),
      rawAssemblyInputs: {
        rawMessageContent: 'https://x.com/post',
        rawMessageEmbedsXml: embeds,
      },
    };
    const prepared = createMinimalPreparedContext();

    const result = buildConversationContext(jobContext, prepared, undefined, TEST_REQUEST_ID);

    expect(result.triggerEmbedsXml).toEqual(embeds);
  });

  it('forwards rawAssemblyInputs.rawIsForwarded as isForwarded', () => {
    const forwardedJobContext = {
      ...createMinimalJobContext(),
      rawAssemblyInputs: {
        rawMessageContent: 'forwarded text',
        rawIsForwarded: true,
      },
    };
    const forwarded = buildConversationContext(
      forwardedJobContext,
      createMinimalPreparedContext(),
      undefined,
      TEST_REQUEST_ID
    );
    expect(forwarded.isForwarded).toBe(true);

    const normal = buildConversationContext(
      createMinimalJobContext(),
      createMinimalPreparedContext(),
      undefined,
      TEST_REQUEST_ID
    );
    expect(normal.isForwarded).toBeUndefined();
  });

  it('forwards the requestId that travels beside the job context', () => {
    // The correlation seam: requestId lives on the job payload's top level, not
    // inside its context, so this hop is the only thing that puts it where the
    // renderer's enrichment-drop warnings can read it.
    const result = buildConversationContext(
      createMinimalJobContext(),
      createMinimalPreparedContext(),
      undefined,
      'req-correlation-9'
    );

    expect(result.requestId).toBe('req-correlation-9');
  });

  it('should include preprocessed attachments when present', () => {
    const jobContext = createMinimalJobContext();
    const prepared = createMinimalPreparedContext();
    const preprocessing: PreprocessingResults = {
      processedAttachments: [
        {
          type: AttachmentType.Image,
          description: 'A sunset',
          originalUrl: 'https://example.com/image.png',
          metadata: { url: 'https://example.com/image.png', contentType: 'image/png' },
        },
      ],
      referenceAttachments: {},
    };

    const result = buildConversationContext(jobContext, prepared, preprocessing, TEST_REQUEST_ID);

    expect(result.preprocessedAttachments).toHaveLength(1);
    expect(result.preprocessedAttachments?.[0].description).toBe('A sunset');
  });

  it('should omit preprocessed attachments when array is empty', () => {
    const jobContext = createMinimalJobContext();
    const prepared = createMinimalPreparedContext();
    const preprocessing: PreprocessingResults = {
      processedAttachments: [],
      referenceAttachments: {},
    };

    const result = buildConversationContext(jobContext, prepared, preprocessing, TEST_REQUEST_ID);

    expect(result.preprocessedAttachments).toBeUndefined();
  });

  it('should pass guild info through', () => {
    const jobContext = createMinimalJobContext();
    jobContext.activePersonaGuildInfo = {
      roles: ['Admin'],
      displayColor: '#FF0000',
    };
    const prepared = createMinimalPreparedContext();

    const result = buildConversationContext(jobContext, prepared, undefined, TEST_REQUEST_ID);

    expect(result.activePersonaGuildInfo).toEqual({
      roles: ['Admin'],
      displayColor: '#FF0000',
    });
  });

  it('should map cross-channel history from prepared context', () => {
    const jobContext = createMinimalJobContext();
    const prepared = createMinimalPreparedContext();
    prepared.crossChannelHistory = [
      {
        channelEnvironment: {
          type: 'dm' as const,
          channel: { id: 'dm-1', name: 'DM', type: 'dm' },
        },
        messages: [
          {
            id: 'msg-1',
            role: MessageRole.User,
            content: 'DM message',
            createdAt: '2026-02-26T10:00:00Z',
          },
        ],
      },
    ];

    const result = buildConversationContext(jobContext, prepared, undefined, TEST_REQUEST_ID);

    expect(result.crossChannelHistory).toHaveLength(1);
    expect(result.crossChannelHistory?.[0].channelEnvironment.type).toBe('dm');
    expect(result.crossChannelHistory?.[0].messages[0].content).toBe('DM message');
  });

  // This is the single resolution boundary for the memory consumers: the wire
  // flags (incognito/isWeighIn) become a SummonAnonymity union exactly once here,
  // so MemoryRetriever/ConversationalRAGService can't re-derive it differently.
  describe('a job with no turn mode', () => {
    beforeEach(() => {
      mockLogger.error.mockClear();
    });

    it('logs one error and runs with no mode when the turn is not anonymous', () => {
      // A persona makes the summon personal; without one it resolves to incognito.
      const jobContext = {
        ...createMinimalJobContext(),
        activePersonaId: 'persona-1',
        activePersonaName: 'Vee',
      };
      const result = buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(result.turnMode).toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledTimes(1);
      expect(mockLogger.error).toHaveBeenCalledWith(
        { requestId: TEST_REQUEST_ID, channelId: 'channel-456' },
        'Job carries no turn mode; running it with no past and no trace'
      );
    });

    it('stays silent for an anonymous turn, whose mode is all off by its anonymity', () => {
      const jobContext = { ...createMinimalJobContext(), incognito: true };

      buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('stays silent when the job carries a mode', () => {
      const jobContext = {
        ...createMinimalJobContext(),
        activePersonaId: 'persona-1',
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
      };

      buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('summonAnonymity resolution', () => {
    it('resolves a personal summon when no anonymity flags are set', () => {
      const jobContext = createMinimalJobContext();
      jobContext.activePersonaId = 'persona-1';
      jobContext.activePersonaName = 'Vee';

      const result = buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(result.summonAnonymity).toEqual({
        kind: 'personal',
        activePersonaId: 'persona-1',
        activePersonaName: 'Vee',
      });
    });

    it('defaults to incognito when isWeighIn is set and incognito is unset', () => {
      const jobContext = createMinimalJobContext();
      jobContext.isWeighIn = true;

      const result = buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(result.summonAnonymity).toEqual({ kind: 'incognito' });
    });

    it('resolves personal when incognito=false overrides weigh-in framing', () => {
      const jobContext = createMinimalJobContext();
      jobContext.isWeighIn = true;
      jobContext.incognito = false;
      jobContext.activePersonaId = 'persona-1';
      jobContext.activePersonaName = 'Vee';

      const result = buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(result.summonAnonymity).toEqual({
        kind: 'personal',
        activePersonaId: 'persona-1',
        activePersonaName: 'Vee',
      });
    });

    it('resolves incognito when incognito=true regardless of persona fields on the wire', () => {
      const jobContext = createMinimalJobContext();
      jobContext.incognito = true;
      jobContext.activePersonaId = 'persona-1';

      const result = buildConversationContext(
        jobContext,
        createMinimalPreparedContext(),
        undefined,
        TEST_REQUEST_ID
      );

      expect(result.summonAnonymity).toEqual({ kind: 'incognito' });
    });
  });
});
