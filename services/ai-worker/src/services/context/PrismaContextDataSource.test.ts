import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetChannelHistoryWindow = vi.hoisted(() => vi.fn());
const mockGetCrossChannelHistory = vi.hoisted(() => vi.fn());
const mockGetMessageByDiscordId = vi.hoisted(() => vi.fn());
const mockGetUserTimezone = vi.hoisted(() => vi.fn());
const mockFindUsableAssistantSummariesByTriggerIds = vi.hoisted(() => vi.fn());
const mockLoggerWarn = vi.hoisted(() => vi.fn());

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: mockLoggerWarn, error: vi.fn() }),
  };
});

vi.mock('@tzurot/conversation-history', () => ({
  ConversationHistoryService: class {
    getCrossChannelHistory = mockGetCrossChannelHistory;
    getMessageByDiscordId = mockGetMessageByDiscordId;
  },
  // A free function, not a service method — it requires `$transaction`, which
  // the service's client type deliberately lacks.
  getChannelHistoryWindow: mockGetChannelHistoryWindow,
  findUsableAssistantSummariesByTriggerIds: mockFindUsableAssistantSummariesByTriggerIds,
}));

vi.mock('@tzurot/identity', () => ({
  UserService: class {
    getUserTimezone = mockGetUserTimezone;
  },
  getOrCreateUserService: () => ({ getUserTimezone: mockGetUserTimezone }),
}));

const mockReadRenderableDigest = vi.hoisted(() => vi.fn());
vi.mock('../recentDaysDigest/recentDaysDigestStore.js', () => ({
  readRenderableDigest: mockReadRenderableDigest,
}));

import { PrismaContextDataSource } from './PrismaContextDataSource.js';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';

const mockFindUnique = vi.fn();
const mockUserFindUnique = vi.fn();
const mockUserFindMany = vi.fn();
const mockPersonalityFindMany = vi.fn();
const mockConversationHistoryFindMany = vi.fn();
const mockPersonaFindMany = vi.fn();
const fakePrisma = {
  userPersonaHistoryConfig: { findUnique: mockFindUnique },
  user: { findUnique: mockUserFindUnique, findMany: mockUserFindMany },
  personality: { findMany: mockPersonalityFindMany },
  conversationHistory: { findMany: mockConversationHistoryFindMany },
  persona: { findMany: mockPersonaFindMany },
} as unknown as PrismaClient;

describe('PrismaContextDataSource', () => {
  let source: PrismaContextDataSource;

  beforeEach(() => {
    vi.clearAllMocks();
    source = new PrismaContextDataSource(fakePrisma);
  });

  it('forwards the history-window params and result untouched', async () => {
    const epoch = new Date('2026-01-01T00:00:00Z');
    const serviceResult = {
      messages: [{ id: 'm1' }],
      meta: {
        inScopeCount: 90,
        evicted: 13,
        take: 77,
        chunk: 13,
        headRowId: 'm1',
        degraded: false,
      },
    };
    mockGetChannelHistoryWindow.mockResolvedValue(serviceResult);

    const params = {
      channelId: 'chan-1',
      cap: 25,
      contextEpoch: epoch,
      maxAgeSeconds: 3600,
      excludeDiscordMessageId: 'trigger-1',
    };
    const result = await source.getChannelHistoryWindow(params);

    expect(mockGetChannelHistoryWindow).toHaveBeenCalledWith(fakePrisma, params);
    // The meta must survive the seam intact — it is the telemetry the window
    // design is judged by, and this adapter is the only thing between the
    // service and the assembler that could drop it.
    expect(result).toEqual(serviceResult);
  });

  it('maps cross-channel params onto the positional service signature', async () => {
    const epoch = new Date('2026-01-01T00:00:00Z');
    mockGetCrossChannelHistory.mockResolvedValue([]);

    await source.getCrossChannelHistory({
      personaId: 'persona-1',
      personalityId: 'pers-1',
      excludeChannelId: 'chan-1',
      limit: 25,
      maxAgeSeconds: 3600,
      contextEpoch: epoch,
    });

    expect(mockGetCrossChannelHistory).toHaveBeenCalledWith('persona-1', 'pers-1', 'chan-1', 25, {
      maxAgeSeconds: 3600,
      contextEpoch: epoch,
    });
  });

  it('normalizes null maxAgeSeconds to undefined for the time filter', async () => {
    mockGetCrossChannelHistory.mockResolvedValue([]);

    await source.getCrossChannelHistory({
      personaId: 'persona-1',
      personalityId: 'pers-1',
      excludeChannelId: 'chan-1',
      limit: 25,
      maxAgeSeconds: null,
    });

    expect(mockGetCrossChannelHistory).toHaveBeenCalledWith('persona-1', 'pers-1', 'chan-1', 25, {
      maxAgeSeconds: undefined,
      contextEpoch: undefined,
    });
  });

  it('delegates getMessageByDiscordId for the transcript DB tier', async () => {
    mockGetMessageByDiscordId.mockResolvedValue({ id: 'm1', content: 'a transcript' });

    const result = await source.getMessageByDiscordId('discord-1');

    expect(mockGetMessageByDiscordId).toHaveBeenCalledWith('discord-1');
    expect(result).toEqual({ id: 'm1', content: 'a transcript' });
  });

  it('looks up users by Discord id for the mention DB fallback', async () => {
    mockUserFindUnique.mockResolvedValue({ id: 'internal-1', username: 'someone' });

    const result = await source.findUserByDiscordId('discord-9');

    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { discordId: 'discord-9' },
      select: { id: true, username: true },
    });
    expect(result).toEqual({ id: 'internal-1', username: 'someone' });
  });

  it('maps denied Discord ids to owned persona ids with a bounded query', async () => {
    mockPersonaFindMany.mockResolvedValue([{ id: 'persona-a' }, { id: 'persona-b' }]);

    const result = await source.getPersonaIdsOwnedByDiscordIds(['d-1', 'd-2']);

    expect(mockPersonaFindMany).toHaveBeenCalledWith({
      where: { owner: { discordId: { in: ['d-1', 'd-2'] } } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: expect.any(Number),
    });
    expect(result).toEqual(['persona-a', 'persona-b']);
  });

  it('warns with counts only when the owned-persona lookup hits its cap, not below it', async () => {
    mockLoggerWarn.mockClear();
    mockPersonaFindMany.mockResolvedValue([{ id: 'persona-a' }]);
    await source.getPersonaIdsOwnedByDiscordIds(['d-1']);
    expect(mockLoggerWarn).not.toHaveBeenCalled();

    const cap = (mockPersonaFindMany.mock.calls[0][0] as { take: number }).take;
    mockPersonaFindMany.mockResolvedValue(
      Array.from({ length: cap }, (_, i) => ({ id: `p-${i}` }))
    );
    await source.getPersonaIdsOwnedByDiscordIds(['d-1', 'd-2']);

    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      { cap, deniedIdCount: 2 },
      'Denied persona lookup hit its cap; some denied personas may be unfiltered'
    );
  });

  it('skips the persona query entirely for an empty denied list', async () => {
    await expect(source.getPersonaIdsOwnedByDiscordIds([])).resolves.toEqual([]);
    expect(mockPersonaFindMany).not.toHaveBeenCalled();
  });

  describe('findUserIdsByDiscordIds', () => {
    const VALID_A = '123456789012345678';
    const VALID_B = '234567890123456789';

    it('maps returned rows to discordId → id with a bounded select', async () => {
      mockUserFindMany.mockResolvedValue([{ id: 'u-1', discordId: VALID_A }]);

      const result = await source.findUserIdsByDiscordIds([VALID_A]);

      expect(mockUserFindMany).toHaveBeenCalledWith({
        where: { discordId: { in: [VALID_A] } },
        select: { id: true, discordId: true },
        take: 1,
      });
      expect(result).toEqual(new Map([[VALID_A, 'u-1']]));
    });

    it('leaves non-snowflake ids, including "unknown", out of the query', async () => {
      mockUserFindMany.mockResolvedValue([{ id: 'u-2', discordId: VALID_B }]);

      await source.findUserIdsByDiscordIds([VALID_B, 'unknown', 'not-a-snowflake']);

      expect(mockUserFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { discordId: { in: [VALID_B] } },
          take: 1,
        })
      );
    });

    it('runs no query for empty or all-invalid input', async () => {
      await expect(source.findUserIdsByDiscordIds([])).resolves.toEqual(new Map());
      await expect(source.findUserIdsByDiscordIds(['unknown'])).resolves.toEqual(new Map());
      expect(mockUserFindMany).not.toHaveBeenCalled();
    });
  });

  describe('getStoredTurnMessageIds', () => {
    const notBefore = new Date('2026-12-27T00:00:00Z');
    const anonymousMetadata = {
      turnMode: { usesPast: false, leavesTrace: false, knowsYou: false },
    };

    it('queries stored, non-deleted user rows in the channel with a bounded, ordered select', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([]);

      await source.getStoredTurnMessageIds({
        channelId: 'chan-1',
        messageIds: ['m-1', 'm-2'],
        notBefore,
      });

      expect(mockConversationHistoryFindMany).toHaveBeenCalledWith({
        where: {
          channelId: 'chan-1',
          role: 'user',
          deletedAt: null,
          createdAt: { gte: notBefore },
          discordMessageId: { hasSome: ['m-1', 'm-2'] },
        },
        select: { discordMessageId: true, messageMetadata: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: expect.any(Number),
      });
    });

    it('omits the createdAt bound when none is given', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([]);

      await source.getStoredTurnMessageIds({ channelId: 'chan-1', messageIds: ['m-1'] });

      const where = (mockConversationHistoryFindMany.mock.calls[0][0] as { where: object }).where;
      expect(where).not.toHaveProperty('createdAt');
    });

    it('returns nothing for a row whose stored mode says it is an anonymous summon', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([
        { discordMessageId: ['m-1'], messageMetadata: anonymousMetadata },
        { discordMessageId: ['m-2'], messageMetadata: null },
      ]);

      const result = await source.getStoredTurnMessageIds({
        channelId: 'chan-1',
        messageIds: ['m-1', 'm-2'],
        notBefore,
      });

      expect(result).toEqual(['m-2']);
    });

    it('returns only queried ids (a row’s other chunk ids do not leak)', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([
        { discordMessageId: ['m-1', 'other-chunk'], messageMetadata: null },
      ]);

      const result = await source.getStoredTurnMessageIds({
        channelId: 'chan-1',
        messageIds: ['m-1'],
        notBefore,
      });

      expect(result).toEqual(['m-1']);
    });

    it('runs no query for empty input', async () => {
      await expect(
        source.getStoredTurnMessageIds({ channelId: 'chan-1', messageIds: [] })
      ).resolves.toEqual([]);
      expect(mockConversationHistoryFindMany).not.toHaveBeenCalled();
    });

    it('warns with counts only when the lookup hits its cap', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([]);
      await source.getStoredTurnMessageIds({ channelId: 'chan-1', messageIds: ['m-1'] });
      expect(mockLoggerWarn).not.toHaveBeenCalled();

      const cap = (mockConversationHistoryFindMany.mock.calls[0][0] as { take: number }).take;
      mockConversationHistoryFindMany.mockResolvedValue(
        Array.from({ length: cap }, (_, i) => ({
          discordMessageId: [`x-${i}`],
          messageMetadata: null,
        }))
      );
      await source.getStoredTurnMessageIds({ channelId: 'chan-1', messageIds: ['m-1', 'm-2'] });

      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { cap, messageIdCount: 2 },
        'Stored-turn lookup hit its cap; some people may be shown as nearby only'
      );
    });
  });

  describe('getDeniedMessageIdsForLiveCopies', () => {
    it('queries denied personas’ rows by message id with a bounded, ordered select', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([{ discordMessageId: ['m-1'] }]);

      await source.getDeniedMessageIdsForLiveCopies(['m-1', 'm-2'], ['p-1', 'p-2']);

      expect(mockConversationHistoryFindMany).toHaveBeenCalledWith({
        where: { personaId: { in: ['p-1', 'p-2'] }, discordMessageId: { hasSome: ['m-1', 'm-2'] } },
        select: { discordMessageId: true },
        orderBy: { id: 'asc' },
        take: expect.any(Number),
      });
    });

    it('returns only queried ids (a row’s other chunk ids do not leak), deduped', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([
        { discordMessageId: ['m-1', 'other-chunk'] },
        { discordMessageId: ['m-1'] },
        { discordMessageId: ['m-2', 'another-chunk'] },
      ]);

      const result = await source.getDeniedMessageIdsForLiveCopies(['m-1', 'm-2', 'm-3'], ['p-1']);

      expect(result).toEqual(['m-1', 'm-2']);
    });

    it('runs no query when either list is empty', async () => {
      await expect(source.getDeniedMessageIdsForLiveCopies([], ['p-1'])).resolves.toEqual([]);
      await expect(source.getDeniedMessageIdsForLiveCopies(['m-1'], [])).resolves.toEqual([]);
      expect(mockConversationHistoryFindMany).not.toHaveBeenCalled();
    });

    it('warns with counts only when the lookup hits its cap, not below it', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([{ discordMessageId: ['m-1'] }]);
      await source.getDeniedMessageIdsForLiveCopies(['m-1'], ['p-1']);
      expect(mockLoggerWarn).not.toHaveBeenCalled();

      const cap = (mockConversationHistoryFindMany.mock.calls[0][0] as { take: number }).take;
      mockConversationHistoryFindMany.mockResolvedValue(
        Array.from({ length: cap }, (_, i) => ({ discordMessageId: [`m-${i}`] }))
      );
      await source.getDeniedMessageIdsForLiveCopies(['m-1', 'm-2'], ['p-1']);

      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { cap, messageIdCount: 2, deniedPersonaCount: 1 },
        'Denied live-copy lookup hit its cap; some live copies may be unfiltered'
      );
    });
  });

  it('delegates getUserTimezone', async () => {
    mockGetUserTimezone.mockResolvedValue('America/New_York');

    await expect(source.getUserTimezone('internal-1')).resolves.toBe('America/New_York');
    expect(mockGetUserTimezone).toHaveBeenCalledWith('internal-1');
  });

  it('reads the context epoch via the composite-key lookup', async () => {
    const reset = new Date('2026-05-01T00:00:00Z');
    mockFindUnique.mockResolvedValue({ lastContextReset: reset });

    const epoch = await source.getContextEpoch('internal-1', 'pers-1', 'persona-1');

    expect(mockFindUnique).toHaveBeenCalledWith({
      where: {
        userId_personalityId_personaId: {
          userId: 'internal-1',
          personalityId: 'pers-1',
          personaId: 'persona-1',
        },
      },
      select: { lastContextReset: true },
    });
    expect(epoch).toEqual(reset);
  });

  it('returns undefined when no history config row exists', async () => {
    mockFindUnique.mockResolvedValue(null);

    await expect(
      source.getContextEpoch('internal-1', 'pers-1', 'persona-1')
    ).resolves.toBeUndefined();
  });

  it('returns undefined when lastContextReset is null', async () => {
    mockFindUnique.mockResolvedValue({ lastContextReset: null });

    await expect(
      source.getContextEpoch('internal-1', 'pers-1', 'persona-1')
    ).resolves.toBeUndefined();
  });

  describe('getPersonalityNamesByIds', () => {
    it('returns a id→name map for the queried ids', async () => {
      mockPersonalityFindMany.mockResolvedValue([
        { id: 'pers-1', name: 'Emily' },
        { id: 'pers-2', name: 'Fallen Emily' },
      ]);

      const result = await source.getPersonalityNamesByIds(['pers-1', 'pers-2']);

      expect(mockPersonalityFindMany).toHaveBeenCalledWith({
        where: { id: { in: ['pers-1', 'pers-2'] } },
        select: { id: true, name: true },
        take: 2,
      });
      expect(result).toEqual(
        new Map([
          ['pers-1', 'Emily'],
          ['pers-2', 'Fallen Emily'],
        ])
      );
    });

    it('short-circuits to an empty map without querying when given no ids', async () => {
      const result = await source.getPersonalityNamesByIds([]);

      expect(result.size).toBe(0);
      expect(mockPersonalityFindMany).not.toHaveBeenCalled();
    });
  });

  describe('getRosterBlurbsByIds', () => {
    it('returns an id-to-blurb map for the queried ids', async () => {
      mockPersonalityFindMany.mockResolvedValue([
        { id: 'pers-1', rosterBlurb: 'Kai is an archivist.' },
        { id: 'pers-2', rosterBlurb: 'Rin is a storm-caller.' },
      ]);

      const result = await source.getRosterBlurbsByIds(['pers-1', 'pers-2']);

      expect(mockPersonalityFindMany).toHaveBeenCalledWith({
        where: { id: { in: ['pers-1', 'pers-2'] }, rosterBlurb: { not: null } },
        select: { id: true, rosterBlurb: true },
        take: 2,
      });
      expect(result).toEqual(
        new Map([
          ['pers-1', 'Kai is an archivist.'],
          ['pers-2', 'Rin is a storm-caller.'],
        ])
      );
    });

    it('drops an empty-string blurb, which the DB filter cannot express', async () => {
      // '' means "generated, the card had nothing describable" — a real stored
      // value, so `not: null` lets it through. It renders identically to the
      // never-generated state, and collapsing the two HERE is what saves every
      // downstream reader from remembering that `'' != null` is true in JS.
      mockPersonalityFindMany.mockResolvedValue([
        { id: 'pers-1', rosterBlurb: '' },
        { id: 'pers-2', rosterBlurb: 'Rin is a storm-caller.' },
      ]);

      const result = await source.getRosterBlurbsByIds(['pers-1', 'pers-2']);

      expect(result.has('pers-1')).toBe(false);
      expect(result.get('pers-2')).toBe('Rin is a storm-caller.');
    });

    it('drops a null blurb that slipped past the query filter', async () => {
      mockPersonalityFindMany.mockResolvedValue([{ id: 'pers-1', rosterBlurb: null }]);

      expect((await source.getRosterBlurbsByIds(['pers-1'])).size).toBe(0);
    });

    it('short-circuits to an empty map without querying when given no ids', async () => {
      const result = await source.getRosterBlurbsByIds([]);

      expect(result.size).toBe(0);
      expect(mockPersonalityFindMany).not.toHaveBeenCalled();
    });
  });

  describe('getUsableAssistantSummariesByTriggerIds', () => {
    it('delegates to the shared lookup with the personality id, trigger ids, and the extended-context ceiling', async () => {
      const map = new Map([['msg-1', 'the stored summary']]);
      mockFindUsableAssistantSummariesByTriggerIds.mockResolvedValue(map);

      const result = await source.getUsableAssistantSummariesByTriggerIds('pers-1', ['msg-1']);

      expect(mockFindUsableAssistantSummariesByTriggerIds).toHaveBeenCalledWith(
        fakePrisma,
        'pers-1',
        ['msg-1'],
        100
      );
      expect(result).toBe(map);
    });
  });

  describe('getUserIdentitiesByDiscordIds', () => {
    it('maps persisted user rows to identities keyed by discord message id', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([
        {
          discordMessageId: ['d-relay-1'],
          personaId: 'persona-uuid',
          persona: { name: 'lila', preferredName: 'Lila', owner: { username: 'lbds137' } },
        },
      ]);

      const result = await source.getUserIdentitiesByDiscordIds(['d-relay-1', 'd-relay-2']);

      // Assert the contract (bounded query + user-scoped, id-matched) without
      // over-coupling to the exact select shape.
      expect(mockConversationHistoryFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            discordMessageId: { hasSome: ['d-relay-1', 'd-relay-2'] },
            role: MessageRole.User,
          },
          take: 2,
        })
      );
      expect(result).toEqual(
        new Map([
          [
            'd-relay-1',
            {
              personaId: 'persona-uuid',
              personaName: 'Lila',
              discordUsername: 'lbds137',
              turnMode: null,
            },
          ],
        ])
      );
    });

    it('carries the turn mode resolved from the matched row metadata, null when unmarked', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([
        {
          discordMessageId: ['d-summon'],
          personaId: 'persona-uuid',
          messageMetadata: {
            incognito: true,
            incognitoKind: 'summon',
            turnMode: { usesPast: false, leavesTrace: false, knowsYou: false },
          },
          persona: { name: 'lila', preferredName: 'Lila', owner: { username: 'lbds137' } },
        },
        {
          discordMessageId: ['d-plain'],
          personaId: 'persona-uuid',
          messageMetadata: {},
          persona: { name: 'lila', preferredName: 'Lila', owner: { username: 'lbds137' } },
        },
      ]);

      const result = await source.getUserIdentitiesByDiscordIds(['d-summon', 'd-plain']);

      expect(mockConversationHistoryFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ messageMetadata: true }),
        })
      );
      expect(result.get('d-summon')?.turnMode).toEqual({
        usesPast: false,
        leavesTrace: false,
        knowsYou: false,
      });
      expect(result.get('d-plain')?.turnMode).toBeNull();
    });

    it('falls back to persona.name when preferredName is null', async () => {
      mockConversationHistoryFindMany.mockResolvedValue([
        {
          discordMessageId: ['d-x'],
          personaId: 'p2',
          persona: { name: 'canonical', preferredName: null, owner: { username: 'u' } },
        },
      ]);

      const result = await source.getUserIdentitiesByDiscordIds(['d-x']);

      expect(result.get('d-x')?.personaName).toBe('canonical');
    });

    it('short-circuits to an empty map without querying when given no ids', async () => {
      const result = await source.getUserIdentitiesByDiscordIds([]);

      expect(result.size).toBe(0);
      expect(mockConversationHistoryFindMany).not.toHaveBeenCalled();
    });
  });

  describe('getRecentDaysDigest', () => {
    it('delegates to readRenderableDigest with the prisma client and ids', async () => {
      const row = { text: 'RECENT DAYS SENTINEL', generatedAt: new Date(), sourceEpoch: null };
      mockReadRenderableDigest.mockResolvedValue(row);

      const result = await source.getRecentDaysDigest('persona-1', 'personality-1');

      expect(mockReadRenderableDigest).toHaveBeenCalledWith(
        fakePrisma,
        'persona-1',
        'personality-1'
      );
      expect(result).toBe(row);
    });
  });
});
