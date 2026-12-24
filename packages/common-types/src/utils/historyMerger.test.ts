/**
 * Tests for HistoryMerger
 *
 * Unit tests for merging extended context messages with database history.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  recoverEmptyDbContent,
  enrichDbMessagesWithExtendedMetadata,
  mergeWithHistory,
} from './historyMerger.js';
import { MessageRole, NO_TEXT_CONTENT_PLACEHOLDER } from '../constants/message.js';
import { type ConversationMessage } from '../types/conversationMessage.js';

/**
 * Create a minimal conversation message for testing
 */
function createMockMessage(overrides: {
  id?: string;
  discordMessageId?: string[];
  content?: string;
  role?: MessageRole;
  createdAt?: Date;
  personaId?: string;
  personaName?: string;
  messageMetadata?: {
    reactions?: Array<{
      emoji: string;
      isCustom: boolean;
      reactors: Array<{ personaId: string; displayName: string }>;
    }>;
    embedsXml?: string[];
    voiceTranscripts?: string[];
    forwardedFrom?: { authorName?: string; authorId?: string; timestamp?: string };
  };
}): ConversationMessage {
  return {
    id: overrides.id ?? 'msg-123',
    discordMessageId: overrides.discordMessageId ?? ['discord-123'],
    content: overrides.content ?? 'Test content',
    role: overrides.role ?? MessageRole.User,
    createdAt: overrides.createdAt ?? new Date('2024-01-01T12:00:00Z'),
    personaId: overrides.personaId ?? 'persona-123',
    personaName: overrides.personaName ?? 'TestUser',
    channelId: 'test-channel',
    guildId: 'test-guild',
    messageMetadata: overrides.messageMetadata,
  };
}

describe('HistoryMerger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('recoverEmptyDbContent', () => {
    it('should recover empty DB content from extended context', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: '', // Empty content
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            content: 'Recovered content from Discord',
          }),
        ],
      ]);

      const recoveredCount = recoverEmptyDbContent(dbHistory, extendedMessageMap);

      expect(recoveredCount).toBe(1);
      expect(dbHistory[0].content).toBe('Recovered content from Discord');
    });

    it('should not modify messages that already have content', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Existing DB content',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            content: 'Different extended content',
          }),
        ],
      ]);

      const recoveredCount = recoverEmptyDbContent(dbHistory, extendedMessageMap);

      expect(recoveredCount).toBe(0);
      expect(dbHistory[0].content).toBe('Existing DB content');
    });

    it('should copy voice transcripts during recovery', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: '',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            content: 'Voice message content',
            messageMetadata: {
              voiceTranscripts: ['Transcript text'],
            },
          }),
        ],
      ]);

      recoverEmptyDbContent(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.voiceTranscripts).toEqual(['Transcript text']);
    });

    it('should recover a row poisoned with the no-text-content placeholder', () => {
      // The forwarded-content-loss bug stored the placeholder sentinel (17 chars)
      // instead of empty string, so a length-only guard treated it as "has
      // content" and skipped recovery. The sentinel must be treated as empty.
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: NO_TEXT_CONTENT_PLACEHOLDER,
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            content: 'Real forwarded content from live Discord',
          }),
        ],
      ]);

      const recoveredCount = recoverEmptyDbContent(dbHistory, extendedMessageMap);

      expect(recoveredCount).toBe(1);
      expect(dbHistory[0].content).toBe('Real forwarded content from live Discord');
    });

    it('should not recover a placeholder row when extended content is also the placeholder', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: NO_TEXT_CONTENT_PLACEHOLDER,
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            content: NO_TEXT_CONTENT_PLACEHOLDER,
          }),
        ],
      ]);

      const recoveredCount = recoverEmptyDbContent(dbHistory, extendedMessageMap);

      // The extended copy is the placeholder itself (length > 0, so the old
      // length-only guard would have accepted it as a source), but the new
      // sentinel check rejects it — placeholder → placeholder is not a valid heal.
      expect(recoveredCount).toBe(0);
      expect(dbHistory[0].content).toBe(NO_TEXT_CONTENT_PLACEHOLDER);
    });

    it('should skip messages without Discord message ID', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: [], // No ID
          content: '',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>();

      const recoveredCount = recoverEmptyDbContent(dbHistory, extendedMessageMap);

      expect(recoveredCount).toBe(0);
    });

    it('should skip when extended context also has empty content', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: '',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            content: '', // Also empty
          }),
        ],
      ]);

      const recoveredCount = recoverEmptyDbContent(dbHistory, extendedMessageMap);

      expect(recoveredCount).toBe(0);
      expect(dbHistory[0].content).toBe('');
    });
  });

  describe('enrichDbMessagesWithExtendedMetadata', () => {
    it('should copy reactions from extended context to DB messages', () => {
      const reactions = [
        {
          emoji: '👍',
          isCustom: false,
          reactors: [{ personaId: 'discord:user-1', displayName: 'Alice' }],
        },
      ];
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            messageMetadata: { reactions },
          }),
        ],
      ]);

      const enrichedCount = enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(enrichedCount).toBe(1);
      expect(dbHistory[0].messageMetadata?.reactions).toEqual(reactions);
    });

    it('should copy embeds from extended context if not present in DB', () => {
      const embedsXml = ['<embed>Test Embed</embed>'];
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            messageMetadata: { embedsXml },
          }),
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.embedsXml).toEqual(embedsXml);
    });

    it('should not overwrite existing embeds in DB message', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
          messageMetadata: { embedsXml: ['<embed>DB Embed</embed>'] },
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            messageMetadata: { embedsXml: ['<embed>Extended Embed</embed>'] },
          }),
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.embedsXml).toEqual(['<embed>DB Embed</embed>']);
    });

    it('copies the forwarded origin from extended context when the DB row lacks it', () => {
      // The persistence-side backfill is deliberately un-awaited and never
      // retries, so a DB row can permanently lack an origin the live fetch has.
      const forwardedFrom = {
        authorName: 'COLD',
        authorId: 'a-1',
        timestamp: '2026-08-18T11:13:53.000Z',
      };
      const dbHistory = [createMockMessage({ discordMessageId: ['msg-1'], content: 'Test' })];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({ discordMessageId: ['msg-1'], messageMetadata: { forwardedFrom } }),
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.forwardedFrom).toEqual(forwardedFrom);
    });

    it('does not overwrite a forwarded origin already on the DB message', () => {
      const persisted = { authorName: 'Persisted', authorId: 'a-1' };
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
          messageMetadata: { forwardedFrom: persisted },
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            messageMetadata: { forwardedFrom: { authorName: 'Live', authorId: 'a-2' } },
          }),
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.forwardedFrom).toEqual(persisted);
    });

    it('completes a partially-persisted origin without disturbing its known fields', () => {
      // A resolve takes its timestamp off the snapshot for free but needs a
      // network fetch for the author, so a fetch failure persists a
      // timestamp-only origin. Gating the merge on the whole object being
      // absent would strand that row partially attributed forever, because
      // this side is the one that retries.
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
          messageMetadata: { forwardedFrom: { timestamp: '2026-08-18T11:13:53.000Z' } },
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
            messageMetadata: {
              forwardedFrom: {
                authorName: 'COLD',
                authorId: 'a-1',
                timestamp: '2026-01-01T00:00:00.000Z',
              },
            },
          }),
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.forwardedFrom).toEqual({
        authorName: 'COLD',
        authorId: 'a-1',
        // The persisted timestamp wins over the live one: present beats fresh.
        timestamp: '2026-08-18T11:13:53.000Z',
      });
    });

    it('leaves the forwarded origin absent when neither side has one', () => {
      const dbHistory = [createMockMessage({ discordMessageId: ['msg-1'], content: 'Test' })];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        ['msg-1', createMockMessage({ discordMessageId: ['msg-1'] })],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].messageMetadata?.forwardedFrom).toBeUndefined();
    });

    it('should copy isForwarded flag from extended context to DB messages', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          {
            ...createMockMessage({
              discordMessageId: ['msg-1'],
            }),
            isForwarded: true,
          },
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].isForwarded).toBe(true);
    });

    it('should not overwrite isForwarded if already true on DB message', () => {
      const dbMsg = {
        ...createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
        }),
        isForwarded: true,
      };
      const dbHistory = [dbMsg];
      const extendedMessageMap = new Map<string, ConversationMessage>([
        [
          'msg-1',
          createMockMessage({
            discordMessageId: ['msg-1'],
          }),
          // isForwarded not set (undefined/false)
        ],
      ]);

      enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(dbHistory[0].isForwarded).toBe(true);
    });

    it('should handle messages not found in extended context', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['msg-1'],
          content: 'Test',
        }),
      ];
      const extendedMessageMap = new Map<string, ConversationMessage>(); // Empty

      const enrichedCount = enrichDbMessagesWithExtendedMetadata(dbHistory, extendedMessageMap);

      expect(enrichedCount).toBe(0);
    });
  });

  describe('mergeWithHistory', () => {
    it('should deduplicate messages by Discord ID', () => {
      const extendedMessages = [
        createMockMessage({
          id: 'ext-1',
          discordMessageId: ['discord-1'],
          content: 'Extended content',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: 'ext-2',
          discordMessageId: ['discord-2'],
          content: 'Unique extended',
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];
      const dbHistory = [
        createMockMessage({
          id: 'db-1',
          discordMessageId: ['discord-1'], // Same as ext-1
          content: 'DB content',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const result = mergeWithHistory(extendedMessages, dbHistory);

      expect(result).toHaveLength(2);
      // DB message should be present (has priority)
      expect(result.some(m => m.content === 'DB content')).toBe(true);
      // Unique extended message should be present
      expect(result.some(m => m.content === 'Unique extended')).toBe(true);
      // Duplicate extended should NOT be present
      expect(result.some(m => m.content === 'Extended content')).toBe(false);
    });

    it('drops the observed copy of a reposted message whose row holds both ids', () => {
      const result = mergeWithHistory(
        [
          createMockMessage({
            id: 'ext-copy',
            discordMessageId: ['copy-1'],
            content: 'Copy as observed',
            createdAt: new Date('2024-01-01T12:00:01Z'),
          }),
        ],
        [
          createMockMessage({
            id: 'db-moved',
            discordMessageId: ['copy-1', 'original-1'],
            content: 'Stored text',
            createdAt: new Date('2024-01-01T12:00:00Z'),
          }),
        ]
      );

      expect(result.map(m => m.content)).toEqual(['Stored text']);
    });

    it('collapses duplicate DB rows sharing a Discord id (multi-personality user turn)', () => {
      // A user @-pinged two characters: the trigger is persisted once per
      // responding personality → two rows, SAME discordMessageId. The
      // channel-scoped fetch returns both; the merge must surface it once.
      const dbHistory = [
        createMockMessage({
          id: 'db-cold',
          discordMessageId: ['user-msg-1'],
          content: 'ping both of you',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: 'db-weaver',
          discordMessageId: ['user-msg-1'], // same Discord id, different personality row
          content: 'ping both of you',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: 'db-cold-reply',
          discordMessageId: ['cold-reply-1'],
          content: 'COLD replies',
          createdAt: new Date('2024-01-01T12:00:30Z'),
        }),
        createMockMessage({
          id: 'db-weaver-reply',
          discordMessageId: ['weaver-reply-1'],
          content: 'Weaver replies',
          createdAt: new Date('2024-01-01T12:00:31Z'),
        }),
      ];

      const result = mergeWithHistory([], dbHistory);

      // Shared user turn appears exactly once...
      expect(result.filter(m => m.content === 'ping both of you')).toHaveLength(1);
      // ...each character's distinct reply (distinct id) is untouched.
      expect(result.some(m => m.content === 'COLD replies')).toBe(true);
      expect(result.some(m => m.content === 'Weaver replies')).toBe(true);
      expect(result).toHaveLength(3);
    });

    it('does not collapse distinct DB messages with different Discord ids', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['a'],
          content: 'first',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          discordMessageId: ['b'],
          content: 'second',
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const result = mergeWithHistory([], dbHistory);

      expect(result).toHaveLength(2);
    });

    it('should sort by timestamp (oldest first)', () => {
      const extendedMessages = [
        createMockMessage({
          discordMessageId: ['discord-3'],
          content: 'Newest',
          createdAt: new Date('2024-01-01T12:05:00Z'),
        }),
      ];
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['discord-1'],
          content: 'Oldest',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          discordMessageId: ['discord-2'],
          content: 'Middle',
          createdAt: new Date('2024-01-01T12:02:00Z'),
        }),
      ];

      const result = mergeWithHistory(extendedMessages, dbHistory);

      expect(result[0].content).toBe('Oldest');
      expect(result[1].content).toBe('Middle');
      expect(result[2].content).toBe('Newest');
    });

    it('should handle empty extended messages', () => {
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['discord-1'],
          content: 'From DB',
        }),
      ];

      const result = mergeWithHistory([], dbHistory);

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('From DB');
    });

    it('should handle empty DB history', () => {
      const extendedMessages = [
        createMockMessage({
          discordMessageId: ['discord-1'],
          content: 'From extended',
        }),
      ];

      const result = mergeWithHistory(extendedMessages, []);

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('From extended');
    });

    it('should enrich DB messages with reactions from extended context', () => {
      const reactions = [
        {
          emoji: '👍',
          isCustom: false,
          reactors: [{ personaId: 'discord:user-1', displayName: 'Alice' }],
        },
      ];
      const extendedMessages = [
        createMockMessage({
          discordMessageId: ['discord-1'],
          content: 'Extended',
          messageMetadata: { reactions },
        }),
      ];
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['discord-1'],
          content: 'DB content',
          // No reactions
        }),
      ];

      const result = mergeWithHistory(extendedMessages, dbHistory);

      // DB message should have been enriched with reactions
      expect(result[0].messageMetadata?.reactions).toEqual(reactions);
    });

    it('should handle string dates correctly', () => {
      const extendedMessages = [
        createMockMessage({
          discordMessageId: ['discord-2'],
          content: 'Second',
          createdAt: '2024-01-01T12:02:00Z' as unknown as Date,
        }),
      ];
      const dbHistory = [
        createMockMessage({
          discordMessageId: ['discord-1'],
          content: 'First',
          createdAt: '2024-01-01T12:01:00Z' as unknown as Date,
        }),
      ];

      const result = mergeWithHistory(extendedMessages, dbHistory);

      expect(result[0].content).toBe('First');
      expect(result[1].content).toBe('Second');
    });
  });
});
