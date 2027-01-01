import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseMessageMetadata,
  mapToConversationMessage,
  mapToConversationMessages,
  mapToHistoryBrowseRow,
  conversationHistorySelect,
  historyBrowseSelect,
  buildChannelHistoryWhere,
  type ConversationHistoryQueryResult,
  type HistoryBrowseQueryResult,
} from './ConversationMessageMapper.js';
import { MessageRole } from '@tzurot/common-types/constants/message';

// Hoisted so the malformed-metadata test below can assert on it — the two
// null/undefined guards and the schema-rejection branch all return
// `undefined`, so only the log line (or its absence) distinguishes them.
const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: vi.fn(),
    }),
  };
});

beforeEach(() => {
  mockLoggerWarn.mockClear();
});

describe('ConversationMessageMapper', () => {
  describe('conversationHistorySelect', () => {
    it('includes all required fields', () => {
      expect(conversationHistorySelect.id).toBe(true);
      expect(conversationHistorySelect.role).toBe(true);
      expect(conversationHistorySelect.content).toBe(true);
      expect(conversationHistorySelect.tokenCount).toBe(true);
      expect(conversationHistorySelect.createdAt).toBe(true);
      expect(conversationHistorySelect.personaId).toBe(true);
      expect(conversationHistorySelect.personalityId).toBe(true);
      expect(conversationHistorySelect.channelId).toBe(true);
      expect(conversationHistorySelect.guildId).toBe(true);
      expect(conversationHistorySelect.discordMessageId).toBe(true);
      expect(conversationHistorySelect.messageMetadata).toBe(true);
    });

    it('includes persona relation with owner', () => {
      expect(conversationHistorySelect.persona).toBeDefined();
      expect(conversationHistorySelect.persona.select.name).toBe(true);
      expect(conversationHistorySelect.persona.select.preferredName).toBe(true);
      expect(conversationHistorySelect.persona.select.owner.select.username).toBe(true);
    });

    it('includes personality relation for multi-AI attribution', () => {
      expect(conversationHistorySelect.personality).toBeDefined();
      expect(conversationHistorySelect.personality.select.name).toBe(true);
    });

    it('does not select displayName (attribution uses the personality name)', () => {
      // Locks the fix for same-display-name persona collisions: displayName must
      // not be fetched, so it can't be reintroduced into attribution.
      expect('displayName' in conversationHistorySelect.personality.select).toBe(false);
    });
  });

  describe('parseMessageMetadata', () => {
    it('returns undefined for null', () => {
      expect(parseMessageMetadata(null)).toBeUndefined();
    });

    it('returns undefined for undefined', () => {
      expect(parseMessageMetadata(undefined)).toBeUndefined();
    });

    it('parses valid metadata with referencedMessages', () => {
      const metadata = {
        referencedMessages: [
          {
            discordMessageId: 'msg-123',
            content: 'Hello',
            authorUsername: 'testuser',
            authorDisplayName: 'Test User',
            timestamp: '2024-01-15T10:00:00Z',
            locationContext: 'Server > #general',
          },
        ],
      };

      const result = parseMessageMetadata(metadata);

      expect(result).toBeDefined();
      expect(result?.referencedMessages).toHaveLength(1);
      expect(result?.referencedMessages?.[0].discordMessageId).toBe('msg-123');
    });

    it('returns undefined for invalid metadata structure', () => {
      const invalidMetadata = {
        referencedMessages: 'not-an-array',
      };

      const result = parseMessageMetadata(invalidMetadata);

      expect(result).toBeUndefined();
    });
  });

  describe('mapToConversationMessage', () => {
    const createMockRecord = (
      overrides: Partial<ConversationHistoryQueryResult> = {}
    ): ConversationHistoryQueryResult => ({
      id: 'msg-uuid-123',
      role: MessageRole.User,
      content: 'Hello, world!',
      tokenCount: 5,
      createdAt: new Date('2024-01-15T10:30:00Z'),
      personaId: 'persona-uuid-456',
      personalityId: 'personality-uuid-789',
      channelId: '123456789012345678',
      guildId: '987654321098765432',
      discordMessageId: ['discord-123'],
      messageMetadata: null,
      persona: {
        name: 'Default Name',
        preferredName: 'Preferred Name',
        owner: {
          username: 'testuser',
        },
      },
      personality: {
        name: 'TestBot',
      },
      ...overrides,
    });

    it('maps all basic fields correctly', () => {
      const record = createMockRecord();

      const result = mapToConversationMessage(record);

      expect(result.id).toBe('msg-uuid-123');
      expect(result.role).toBe(MessageRole.User);
      expect(result.content).toBe('Hello, world!');
      expect(result.tokenCount).toBe(5);
      expect(result.createdAt).toEqual(new Date('2024-01-15T10:30:00Z'));
      expect(result.personaId).toBe('persona-uuid-456');
      expect(result.discordMessageId).toEqual(['discord-123']);
    });

    it('uses preferredName when available', () => {
      const record = createMockRecord({
        persona: {
          name: 'Default Name',
          preferredName: 'Preferred Name',
          owner: { username: 'testuser' },
        },
      });

      const result = mapToConversationMessage(record);

      expect(result.personaName).toBe('Preferred Name');
    });

    it('falls back to name when preferredName is null', () => {
      const record = createMockRecord({
        persona: {
          name: 'Default Name',
          preferredName: null,
          owner: { username: 'testuser' },
        },
      });

      const result = mapToConversationMessage(record);

      expect(result.personaName).toBe('Default Name');
    });

    it('includes discordUsername for disambiguation', () => {
      const record = createMockRecord({
        persona: {
          name: 'Name',
          preferredName: null,
          owner: { username: 'discord_user_123' },
        },
      });

      const result = mapToConversationMessage(record);

      expect(result.discordUsername).toBe('discord_user_123');
    });

    it('converts null tokenCount to undefined', () => {
      const record = createMockRecord({
        tokenCount: null,
      });

      const result = mapToConversationMessage(record);

      expect(result.tokenCount).toBeUndefined();
    });

    it('parses valid messageMetadata', () => {
      const record = createMockRecord({
        messageMetadata: {
          referencedMessages: [
            {
              discordMessageId: 'ref-msg-1',
              content: 'Referenced content',
              authorUsername: 'author',
              authorDisplayName: 'Author',
              timestamp: '2024-01-15T10:00:00Z',
              locationContext: 'Server > #general',
            },
          ],
        },
      });

      const result = mapToConversationMessage(record);

      expect(result.messageMetadata).toBeDefined();
      expect(result.messageMetadata?.referencedMessages).toHaveLength(1);
    });

    it('handles assistant role', () => {
      const record = createMockRecord({
        role: MessageRole.Assistant,
      });

      const result = mapToConversationMessage(record);

      expect(result.role).toBe(MessageRole.Assistant);
    });

    it('uses the unique personality name for attribution', () => {
      const record = createMockRecord({
        role: MessageRole.Assistant,
        personality: { name: 'Fallen Emily' },
      });

      const result = mapToConversationMessage(record);

      expect(result.personalityName).toBe('Fallen Emily');
    });

    it('keeps same-display-name personalities distinct via their name fields', () => {
      // The bug: two personalities both display "Emily" but have distinct names.
      // Attribution must reflect the names, or the chat log collapses them.
      const fallen = mapToConversationMessage(
        createMockRecord({ role: MessageRole.Assistant, personality: { name: 'Fallen Emily' } })
      );
      const emily = mapToConversationMessage(
        createMockRecord({ role: MessageRole.Assistant, personality: { name: 'Emily' } })
      );

      expect(fallen.personalityName).toBe('Fallen Emily');
      expect(emily.personalityName).toBe('Emily');
      expect(fallen.personalityName).not.toBe(emily.personalityName);
    });

    it('restores isForwarded from messageMetadata', () => {
      const record = createMockRecord({
        messageMetadata: {
          isForwarded: true,
        },
      });

      const result = mapToConversationMessage(record);

      expect(result.isForwarded).toBe(true);
      expect(result.messageMetadata?.isForwarded).toBe(true);
    });

    it('does not set isForwarded when not in metadata', () => {
      const record = createMockRecord({
        messageMetadata: {
          referencedMessages: [],
        },
      });

      const result = mapToConversationMessage(record);

      expect(result.isForwarded).toBeUndefined();
    });

    it('maps channelId and guildId for cross-channel history', () => {
      const record = createMockRecord({
        channelId: '111222333444555666',
        guildId: '999888777666555444',
      });

      const result = mapToConversationMessage(record);

      expect(result.channelId).toBe('111222333444555666');
      expect(result.guildId).toBe('999888777666555444');
    });

    it('maps null guildId for DM channels', () => {
      const record = createMockRecord({
        channelId: '111222333444555666',
        guildId: null,
      });

      const result = mapToConversationMessage(record);

      expect(result.channelId).toBe('111222333444555666');
      expect(result.guildId).toBeNull();
    });
  });

  describe('historyBrowseSelect + mapToHistoryBrowseRow', () => {
    const createBrowseRecord = (
      overrides: Partial<HistoryBrowseQueryResult> = {}
    ): HistoryBrowseQueryResult => ({
      id: 'row-uuid-1',
      role: MessageRole.User,
      content: 'Hello character',
      createdAt: new Date('2026-01-15T10:00:00Z'),
      messageMetadata: null,
      persona: {
        name: 'Persona Name',
        preferredName: null,
      },
      personality: {
        name: 'Lilith',
      },
      ...overrides,
    });

    describe('historyBrowseSelect', () => {
      it('carries messageMetadata (the incognito derivation reads it)', () => {
        expect(historyBrowseSelect.messageMetadata).toBe(true);
      });

      it('still omits thinkingContent, tokenCount and discordMessageId', () => {
        expect(historyBrowseSelect).not.toHaveProperty('thinkingContent');
        expect(historyBrowseSelect).not.toHaveProperty('tokenCount');
        expect(historyBrowseSelect).not.toHaveProperty('discordMessageId');
      });
    });

    describe('mapToHistoryBrowseRow', () => {
      it('maps a user row: speaker is the persona, incognito false without metadata', () => {
        const row = mapToHistoryBrowseRow(createBrowseRecord());

        expect(row).toEqual({
          id: 'row-uuid-1',
          role: 'user',
          content: 'Hello character',
          createdAt: new Date('2026-01-15T10:00:00Z'),
          speakerName: 'Persona Name',
          incognito: false,
        });
      });

      it('maps an assistant row: speaker is the CHARACTER (stored personaId is the invoker)', () => {
        const row = mapToHistoryBrowseRow(
          createBrowseRecord({
            role: MessageRole.Assistant,
            content: 'Hello human',
            personality: { name: 'Lilith' },
          })
        );

        expect(row.speakerName).toBe('Lilith');
        expect(row.role).toBe('assistant');
      });

      it('marks a row incognito when the old incognito mark is true', () => {
        const row = mapToHistoryBrowseRow(
          createBrowseRecord({ messageMetadata: { incognito: true } })
        );

        expect(row.incognito).toBe(true);
      });

      it('marks a turnMode-only private row (no incognito key) — the resolved mode leaves no trace', () => {
        const row = mapToHistoryBrowseRow(
          createBrowseRecord({
            messageMetadata: { turnMode: { usesPast: true, leavesTrace: false, knowsYou: true } },
          })
        );

        expect(row.incognito).toBe(true);
      });

      it('marks a row with a malformed turnMode (all-off resolves to no trace)', () => {
        const row = mapToHistoryBrowseRow(
          createBrowseRecord({ messageMetadata: { turnMode: 'not-a-mode' } })
        );

        expect(row.incognito).toBe(true);
      });

      it('does NOT mark a row incognito when the flag is false or absent', () => {
        expect(mapToHistoryBrowseRow(createBrowseRecord()).incognito).toBe(false);
        expect(
          mapToHistoryBrowseRow(createBrowseRecord({ messageMetadata: { incognito: false } }))
            .incognito
        ).toBe(false);
        expect(mapToHistoryBrowseRow(createBrowseRecord({ messageMetadata: {} })).incognito).toBe(
          false
        );
      });

      it('degrades to incognito false when the metadata blob is malformed (never an unmarked incognito turn)', () => {
        const row = mapToHistoryBrowseRow(createBrowseRecord({ messageMetadata: 'not-an-object' }));

        expect(row.incognito).toBe(false);
      });
    });
  });

  describe('mapToConversationMessages', () => {
    it('maps empty array', () => {
      const result = mapToConversationMessages([]);

      expect(result).toEqual([]);
    });

    it('maps multiple records', () => {
      const records: ConversationHistoryQueryResult[] = [
        {
          id: 'msg-1',
          role: MessageRole.User,
          content: 'First message',
          tokenCount: 3,
          createdAt: new Date('2024-01-15T10:00:00Z'),
          personaId: 'persona-1',
          personalityId: 'personality-1',
          channelId: '123456789012345678',
          guildId: '987654321098765432',
          discordMessageId: ['d-1'],
          messageMetadata: null,
          persona: {
            name: 'User',
            preferredName: null,
            owner: { username: 'user1' },
          },
          personality: { name: 'TestBot' },
        },
        {
          id: 'msg-2',
          role: MessageRole.Assistant,
          content: 'Second message',
          tokenCount: 4,
          createdAt: new Date('2024-01-15T10:01:00Z'),
          personaId: 'persona-2',
          personalityId: 'personality-1',
          channelId: '123456789012345678',
          guildId: '987654321098765432',
          discordMessageId: ['d-2'],
          messageMetadata: null,
          persona: {
            name: 'Assistant',
            preferredName: 'AI',
            owner: { username: 'system' },
          },
          personality: { name: 'TestBot' },
        },
      ];

      const result = mapToConversationMessages(records);

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('msg-1');
      expect(result[0].personaName).toBe('User');
      expect(result[1].id).toBe('msg-2');
      expect(result[1].personaName).toBe('AI');
    });

    it('preserves order of input records', () => {
      const records: ConversationHistoryQueryResult[] = [
        {
          id: 'first',
          role: MessageRole.User,
          content: 'First',
          tokenCount: 1,
          createdAt: new Date(),
          personaId: 'p1',
          personalityId: 'personality-1',
          channelId: '123456789012345678',
          guildId: null,
          discordMessageId: [],
          messageMetadata: null,
          persona: { name: 'N', preferredName: null, owner: { username: 'u' } },
          personality: { name: 'TestBot' },
        },
        {
          id: 'second',
          role: MessageRole.User,
          content: 'Second',
          tokenCount: 1,
          createdAt: new Date(),
          personaId: 'p2',
          personalityId: 'personality-1',
          channelId: '123456789012345678',
          guildId: null,
          discordMessageId: [],
          messageMetadata: null,
          persona: { name: 'N', preferredName: null, owner: { username: 'u' } },
          personality: { name: 'TestBot' },
        },
      ];

      const result = mapToConversationMessages(records);

      expect(result[0].id).toBe('first');
      expect(result[1].id).toBe('second');
    });
  });
});
describe('parseMessageMetadata — null/invalid guards', () => {
  it('returns undefined for null (SQL NULL round-trip)', () => {
    expect(parseMessageMetadata(null)).toBeUndefined();
  });

  it('returns undefined for undefined', () => {
    expect(parseMessageMetadata(undefined)).toBeUndefined();
  });

  it('returns undefined for a shape the schema rejects', () => {
    expect(parseMessageMetadata({ referencedMessages: 'not-an-array' })).toBeUndefined();
  });

  it('returns the parsed metadata for a valid shape', () => {
    const valid = { referencedMessages: [] };
    expect(parseMessageMetadata(valid)).toEqual(valid);
  });

  it('keeps the rest of the blob when a stored forwardedFrom timestamp is malformed', () => {
    // The reason forwardedOriginSchema.timestamp is a bare string while the
    // backfill REQUEST schema tightens it to .datetime(): this function is
    // all-or-nothing, so a strict field here would take referencedMessages,
    // embedsXml and reactions down with one bad value written by an older
    // build. Pinned because the tempting "fix" is to tighten the shared
    // schema, and nothing else would fail if someone did.
    const stored = {
      referencedMessages: [],
      embedsXml: ['<embed />'],
      isForwarded: true,
      forwardedFrom: { authorName: 'COLD', timestamp: 'yesterday' },
    };

    const result = parseMessageMetadata(stored);

    expect(result?.embedsXml).toEqual(['<embed />']);
    expect(result?.isForwarded).toBe(true);
    expect(result?.forwardedFrom?.authorName).toBe('COLD');
  });
});

describe('buildChannelHistoryWhere', () => {
  it('omits the personalityId predicate when not supplied (unscoped/shared)', () => {
    const where = buildChannelHistoryWhere({ channelId: 'chan-1' });

    expect(where).not.toHaveProperty('personalityId');
  });

  it('includes the personalityId predicate when supplied (scoped/isolated)', () => {
    const where = buildChannelHistoryWhere({ channelId: 'chan-1', personalityId: 'persona-a' });

    expect(where).toHaveProperty('personalityId', 'persona-a');
  });

  it('combines the personalityId predicate with the other filters', () => {
    const cutoff = new Date('2024-01-01T00:00:00Z');
    const where = buildChannelHistoryWhere({
      channelId: 'chan-1',
      cutoff,
      excludeDiscordMessageId: 'discord-1',
      personalityId: 'persona-a',
    });

    expect(where).toMatchObject({
      channelId: 'chan-1',
      deletedAt: null,
      createdAt: { gte: cutoff },
      NOT: { discordMessageId: { has: 'discord-1' } },
      personalityId: 'persona-a',
    });
  });
});

describe('buildChannelHistoryWhere — reroll exclusions', () => {
  it('excludes the named row ids', () => {
    const where = buildChannelHistoryWhere({ channelId: 'chan-1', excludeRowIds: ['row-1'] });

    expect(where).toMatchObject({ NOT: { id: { in: ['row-1'] } } });
  });

  it('ANDs a row exclusion with the trigger exclusion (both stay excluded)', () => {
    const where = buildChannelHistoryWhere({
      channelId: 'chan-1',
      excludeDiscordMessageId: 'discord-1',
      excludeRowIds: ['row-1'],
    });

    expect(where.NOT).toEqual([
      { discordMessageId: { has: 'discord-1' } },
      { id: { in: ['row-1'] } },
    ]);
  });

  it('treats an empty row list as no exclusion', () => {
    const where = buildChannelHistoryWhere({ channelId: 'chan-1', excludeRowIds: [] });

    expect(where).not.toHaveProperty('NOT');
  });

  it('merges createdBefore and the cutoff into ONE createdAt condition', () => {
    const cutoff = new Date('2024-01-01T00:00:00Z');
    const createdBefore = new Date('2024-02-01T00:00:00Z');
    const where = buildChannelHistoryWhere({ channelId: 'chan-1', cutoff, createdBefore });

    expect(where.createdAt).toEqual({ gte: cutoff, lt: createdBefore });
  });

  it('applies createdBefore alone as an exclusive upper bound', () => {
    const createdBefore = new Date('2024-02-01T00:00:00Z');
    const where = buildChannelHistoryWhere({ channelId: 'chan-1', createdBefore });

    expect(where.createdAt).toStrictEqual({ lt: createdBefore });
  });

  it('applies the cutoff alone as an inclusive lower bound with no upper key', () => {
    const cutoff = new Date('2024-01-01T00:00:00Z');
    const where = buildChannelHistoryWhere({ channelId: 'chan-1', cutoff });

    expect(where.createdAt).toStrictEqual({ gte: cutoff });
  });
});

describe('parseMessageMetadata — SQL NULL vs malformed value (log-only distinction)', () => {
  it('does not warn on a SQL NULL — that is not a validation failure', () => {
    expect(parseMessageMetadata(null)).toBeUndefined();
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('does not warn on an absent column — that is not a validation failure', () => {
    expect(parseMessageMetadata(undefined)).toBeUndefined();
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('keeps incognito beside a malformed turnMode, which reads as all off', () => {
    const parsed = parseMessageMetadata({ incognito: true, turnMode: 'x' });

    expect(parsed).toEqual({
      incognito: true,
      turnMode: { usesPast: false, leavesTrace: false, knowsYou: false },
    });
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('warns on a malformed stored blob that fails schema validation', () => {
    // A bare number can never satisfy the object schema, so this reliably
    // takes the failure branch regardless of what fields it checks.
    expect(parseMessageMetadata(42)).toBeUndefined();
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn.mock.calls[0][1]).toContain('Invalid messageMetadata');
  });
});
