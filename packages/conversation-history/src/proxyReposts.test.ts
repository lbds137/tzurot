/**
 * Unit tests for judging missing user rows: which posts are asked about, and what
 * each kind of doubt does to a row. The real chain runs in
 * `proxyReposts.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import type { ObservedSyncMessage } from '@tzurot/common-types/services/conversationSyncDiff';
import type {
  ProxyMessageLookup,
  ProxyMessageLookupResult,
} from '@tzurot/common-types/services/pluralKitMessageLookup';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

// Hoisted so the info line's counts can be asserted on.
const { mockLoggerInfo, mockLoggerError } = vi.hoisted(() => ({
  mockLoggerInfo: vi.fn(),
  mockLoggerError: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: vi.fn(),
      error: mockLoggerError,
    }),
  };
});

const { mockRecordProxyRepostDeferrals, mockClearProxyRepostDeferrals } = vi.hoisted(() => ({
  mockRecordProxyRepostDeferrals: vi.fn(),
  mockClearProxyRepostDeferrals: vi.fn(),
}));

vi.mock('./lockHistoryRows.js', () => ({ lockHistoryRows: vi.fn() }));
vi.mock('./messageMetadataMerge.js', () => ({
  clearProxyRepostDeferrals: mockClearProxyRepostDeferrals,
}));
vi.mock('./proxyRepostDeferralStore.js', () => ({
  recordProxyRepostDeferrals: mockRecordProxyRepostDeferrals,
}));

import {
  judgeMissingUserRows,
  moveRowsToCopy,
  type RateLimitState,
  type SettledCopy,
} from './proxyReposts.js';
import { lockHistoryRows } from './lockHistoryRows.js';

const CHANNEL = 'channel-1';
const NOW = Date.parse('2026-06-01T12:00:00.000Z');
/** Second 0: long enough ago that an unknown post is not young. */
const BASE = NOW - 60 * 60_000;

const snowflake = (ms: number) => (BigInt(ms) - 1420070400000n) << 22n;
const idAt = (seconds: number) => snowflake(BASE + seconds * 1000).toString();
const ORIGINAL = idAt(0);

const post = (
  id: string,
  foreignWebhook: ObservedSyncMessage['foreignWebhook'] = { applicationId: PLURALKIT_APP_ID }
): ObservedSyncMessage => ({ id, content: 'x', createdAt: new Date(BASE), foreignWebhook });

const found = (copyId: string, originalId = ORIGINAL): ProxyMessageLookupResult => ({
  kind: 'found',
  copyId,
  originalId,
});

function setup() {
  const findMany = vi.fn().mockResolvedValue([]);
  const update = vi.fn().mockResolvedValue({});
  const $transaction = vi.fn();
  const prisma = { conversationHistory: { findMany, update }, $transaction };
  $transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(prisma));
  const lookup = vi.fn<ProxyMessageLookup>().mockResolvedValue({ kind: 'not-found' });
  const settled = new TTLCache<SettledCopy>();

  const judge = (over: Partial<Parameters<typeof judgeMissingUserRows>[0]> = {}) =>
    judgeMissingUserRows({
      prisma: prisma as unknown as PrismaClient,
      lookup,
      settled,
      channelId: CHANNEL,
      rows: [{ id: 'row', discordMessageId: [ORIGINAL] }],
      observedMessages: [post(idAt(1))],
      upperBound: BigInt(idAt(600)),
      now: NOW,
      ...over,
    });
  return { judge, lookup, findMany, update, $transaction, settled, prisma };
}

const GONE = { kept: [], deferred: [], gone: ['row'] };
const DEFERRED = { kept: [], deferred: ['row'], gone: [] };
const KEPT = { kept: ['row'], deferred: [], gone: [] };

describe('judgeMissingUserRows', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    vi.clearAllMocks();
    mockRecordProxyRepostDeferrals.mockResolvedValue(undefined);
    mockClearProxyRepostDeferrals.mockResolvedValue(0);
    t = setup();
  });

  it('does nothing without rows', async () => {
    expect(await t.judge({ rows: [] })).toEqual({ kept: [], deferred: [], gone: [] });
    expect(t.findMany).not.toHaveBeenCalled();
    expect(t.lookup).not.toHaveBeenCalled();
  });

  it('puts the copy’s id before the ids the row holds', async () => {
    t.lookup.mockResolvedValue(found(idAt(1)));
    t.findMany
      .mockResolvedValueOnce([]) // our own posts
      .mockResolvedValueOnce([{ id: 'row' }])
      .mockResolvedValueOnce([{ id: 'row', discordMessageId: [ORIGINAL] }]);

    expect(await t.judge()).toEqual(KEPT);
    expect(mockRecordProxyRepostDeferrals).not.toHaveBeenCalled();
    expect(t.update).toHaveBeenCalledWith({
      where: { id: 'row' },
      data: { discordMessageId: { set: [idAt(1), ORIGINAL] } },
    });
  });

  describe('which posts it asks about', () => {
    it.each([
      ['a message that is no webhook post', { id: idAt(1), content: 'x', createdAt: new Date() }],
      ['another application’s post', post(idAt(1), { applicationId: '431544605209788416' })],
      ['a post before the message', post(idAt(-1))],
      ['a post after the window', post(idAt(PROXY_REPOST.REPOST_WINDOW_MS / 1000 + 1))],
      ['a post without a valid id', post('nope')],
    ])('skips %s', async (_, message) => {
      expect(await t.judge({ observedMessages: [message] })).toEqual(GONE);
      expect(t.lookup).not.toHaveBeenCalled();
      // No candidate, so no query for our own posts either.
      expect(t.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['a post by an unnamed application', post(idAt(1), {})],
      ['a post at the window’s last moment', post(idAt(PROXY_REPOST.REPOST_WINDOW_MS / 1000))],
    ])('asks about %s', async (_, message) => {
      await t.judge({ observedMessages: [message] });
      expect(t.lookup.mock.calls).toEqual([[message.id]]);
    });

    it('asks nearest first and stops at the match', async () => {
      t.lookup.mockImplementation(async id => (id === idAt(2) ? found(id) : { kind: 'not-found' }));

      const verdicts = await t.judge({ observedMessages: [3, 2, 1].map(s => post(idAt(s))) });

      expect(verdicts).toEqual(KEPT);
      expect(t.lookup.mock.calls).toEqual([[idAt(1)], [idAt(2)]]);
    });

    it('skips a post stored on a character’s reply', async () => {
      t.findMany.mockResolvedValueOnce([{ discordMessageId: [idAt(1)] }]);

      expect(await t.judge()).toEqual(GONE);
      expect(t.lookup).not.toHaveBeenCalled();
      expect(t.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            channelId: CHANNEL,
            role: MessageRole.Assistant,
            discordMessageId: { hasSome: [idAt(1)] },
          },
        })
      );
    });

    it('asks once per pass about a post two rows share', async () => {
      const rows = ['a', 'b'].map(id => ({ id, discordMessageId: [ORIGINAL] }));
      t.lookup.mockRejectedValue(new Error('boom'));

      expect(await t.judge({ rows })).toEqual({ kept: [], deferred: ['a', 'b'], gone: [] });
      expect(t.lookup).toHaveBeenCalledTimes(1);
    });
  });

  describe('doubt defers', () => {
    it('when PluralKit names this message under another copy, and does not remember it', async () => {
      t.lookup.mockResolvedValue(found(idAt(5)));

      expect(await t.judge()).toEqual(DEFERRED);
      expect(t.$transaction).not.toHaveBeenCalled();
      expect(t.settled.get(idAt(1))).toBeNull();
    });

    it('when the lookup throws', async () => {
      t.lookup.mockRejectedValue(new Error('boom'));
      expect(await t.judge()).toEqual(DEFERRED);
    });

    it('when the snapshot’s end is unknown', async () => {
      expect(await t.judge({ upperBound: null })).toEqual(DEFERRED);
    });

    it('when the row has no valid Discord id', async () => {
      const rows = [{ id: 'row', discordMessageId: ['', 'nope'] }];
      expect(await t.judge({ rows })).toEqual(DEFERRED);
      // Without a newest id it has no candidate, so no query for our own posts either.
      expect(t.findMany).not.toHaveBeenCalled();
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockRecordProxyRepostDeferrals).toHaveBeenCalledWith(t.prisma, [
        {
          rowId: 'row',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
      ]);
    });

    it('when the move fails', async () => {
      t.lookup.mockResolvedValue(found(idAt(1)));
      t.$transaction.mockRejectedValue(new Error('lock timeout'));
      expect(await t.judge()).toEqual(DEFERRED);
      expect(mockRecordProxyRepostDeferrals).toHaveBeenCalledWith(t.prisma, [
        {
          rowId: 'row',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            deferredMessageId: ORIGINAL,
            candidateCopyIds: [idAt(1)],
            copyMayFollow: false,
          },
        },
      ]);
    });

    it('still returns deferred verdicts if persisting deferrals throws', async () => {
      t.lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });
      mockRecordProxyRepostDeferrals.mockRejectedValueOnce(new Error('persist failed'));

      expect(await t.judge()).toEqual(DEFERRED);
      expect(mockLoggerError).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: CHANNEL, deferredCount: 1 }),
        'Failed to persist proxy repost deferrals'
      );
    });

    it.each([
      ['fails', () => Promise.reject(new Error('db down'))],
      [
        'is cut short',
        () =>
          Promise.resolve(
            Array.from({ length: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP + 1 }, () => ({
              discordMessageId: ['1'],
            }))
          ),
      ],
    ])('when the query for our own posts %s, for rows with a candidate only', async (_, query) => {
      t.findMany.mockImplementation(query);
      const rows = [
        { id: 'near', discordMessageId: [ORIGINAL] },
        { id: 'alone', discordMessageId: [idAt(100)] },
      ];

      expect(await t.judge({ rows })).toEqual({ kept: [], deferred: ['near'], gone: ['alone'] });
      expect(t.lookup).not.toHaveBeenCalled();
    });
  });

  it('calls the row gone when each nearby copy belongs to another message', async () => {
    t.lookup.mockResolvedValue(found(idAt(1), idAt(-5)));
    expect(await t.judge()).toEqual(GONE);
  });

  describe('settled answers', () => {
    it('reuses a settled copy of this row without asking', async () => {
      t.settled.set(idAt(1), { originalId: ORIGINAL });
      expect(await t.judge()).toEqual(KEPT);
      expect(t.lookup).not.toHaveBeenCalled();
    });

    it('reuses a settled "no copy" without asking', async () => {
      t.settled.set(idAt(1), { originalId: null });
      expect(await t.judge()).toEqual(GONE);
      expect(t.lookup).not.toHaveBeenCalled();
    });

    it('stores a found copy under its original', async () => {
      t.lookup.mockResolvedValue(found(idAt(1)));
      expect(await t.judge()).toEqual(KEPT);
      expect(t.settled.get(idAt(1))).toEqual({ originalId: ORIGINAL });
    });

    it('stores an old not-found as no copy', async () => {
      expect(await t.judge()).toEqual(GONE);
      expect(t.settled.get(idAt(1))).toEqual({ originalId: null });
    });

    it('does not store a young not-found, and defers', async () => {
      const postMs = BASE + 1000;
      expect(await t.judge({ now: postMs + PROXY_REPOST.LOOKUP_GRACE_MS - 1 })).toEqual(DEFERRED);
      expect(t.settled.get(idAt(1))).toBeNull();
    });

    it('counts a not-found exactly at the grace limit as old', async () => {
      const postMs = BASE + 1000;
      expect(await t.judge({ now: postMs + PROXY_REPOST.LOOKUP_GRACE_MS })).toEqual(GONE);
      expect(t.settled.get(idAt(1))).toEqual({ originalId: null });
    });

    it('does not store an unavailable answer, and defers', async () => {
      t.lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });
      expect(await t.judge()).toEqual(DEFERRED);
      expect(t.settled.get(idAt(1))).toBeNull();
    });

    it('asks a shared post once per pass, so a second row reads the same answer', async () => {
      const copy = post(idAt(1));
      const rows = [
        { id: 'row-a', discordMessageId: [ORIGINAL] },
        { id: 'row-b', discordMessageId: [idAt(-1)] },
      ];
      // Not exact (another copy id), so it is not settled: only the pass's memo can answer for row-b.
      t.lookup.mockResolvedValue(found(idAt(2), ORIGINAL));

      expect(await t.judge({ rows, observedMessages: [copy] })).toEqual({
        kept: [],
        deferred: ['row-a'],
        gone: ['row-b'],
      });
      expect(t.lookup).toHaveBeenCalledTimes(1);
    });
  });

  describe('the lookups of one pass', () => {
    const CAP = PROXY_REPOST.MAX_LOOKUPS_PER_PASS;

    it('asks at most the cap, then defers the row', async () => {
      const observedMessages = Array.from({ length: CAP + 1 }, (_, i) => post(idAt(i + 1)));

      expect(await t.judge({ observedMessages })).toEqual(DEFERRED);
      expect(t.lookup.mock.calls).toEqual(Array.from({ length: CAP }, (_, i) => [idAt(i + 1)]));
    });

    it('asks nothing more after a rate limit', async () => {
      t.lookup.mockResolvedValueOnce({ kind: 'unavailable', rateLimited: true });

      expect(await t.judge({ observedMessages: [post(idAt(1)), post(idAt(2))] })).toEqual(DEFERRED);
      expect(t.lookup.mock.calls).toEqual([[idAt(1)]]);
      expect(mockLoggerError).not.toHaveBeenCalled();
    });

    it('shares rate-limit cooldown across passes via rateLimit state', async () => {
      const rateLimit: RateLimitState = { until: 0 };
      t.lookup.mockResolvedValueOnce({ kind: 'unavailable', rateLimited: true });

      expect(
        await t.judge({
          observedMessages: [post(idAt(1)), post(idAt(2))],
          rateLimit,
          now: NOW,
        })
      ).toEqual(DEFERRED);
      expect(rateLimit.until).toBe(NOW + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS);
      expect(t.lookup).toHaveBeenCalledTimes(1);

      // Before cooldown expires: zero lookups.
      expect(
        await t.judge({
          observedMessages: [post(idAt(1))],
          rateLimit,
          now: NOW + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS - 1,
        })
      ).toEqual(DEFERRED);
      expect(t.lookup).toHaveBeenCalledTimes(1);

      // At cooldown expiry: asks again.
      t.lookup.mockResolvedValueOnce(found(idAt(1)));
      expect(
        await t.judge({
          observedMessages: [post(idAt(1))],
          rateLimit,
          now: NOW + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS,
        })
      ).toEqual(KEPT);
      expect(t.lookup).toHaveBeenCalledTimes(2);
    });

    it('asks the next post after an unavailable answer that is not a rate limit and does not set rateLimit.until', async () => {
      const rateLimit: RateLimitState = { until: 0 };
      t.lookup
        .mockResolvedValueOnce({ kind: 'unavailable', rateLimited: false })
        .mockResolvedValueOnce(found(idAt(2)));

      expect(
        await t.judge({ observedMessages: [post(idAt(1)), post(idAt(2))], rateLimit })
      ).toEqual(KEPT);
      expect(t.lookup.mock.calls).toEqual([[idAt(1)], [idAt(2)]]);
      expect(rateLimit.until).toBe(0);
    });
  });

  describe('deferral persistence payload', () => {
    it('records copyMayFollow=false when upperBound covers the repost window and excludes ruled-out candidates', async () => {
      t.lookup
        .mockResolvedValueOnce({ kind: 'not-found' })
        .mockResolvedValueOnce({ kind: 'unavailable', rateLimited: false });

      expect(
        await t.judge({
          observedMessages: [post(idAt(1)), post(idAt(2))],
          upperBound: snowflake(BASE + PROXY_REPOST.REPOST_WINDOW_MS),
        })
      ).toEqual(DEFERRED);

      expect(mockRecordProxyRepostDeferrals).toHaveBeenCalledWith(t.prisma, [
        {
          rowId: 'row',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            deferredMessageId: ORIGINAL,
            candidateCopyIds: [idAt(2)],
            copyMayFollow: false,
          },
        },
      ]);
    });

    it('records copyMayFollow=true when upperBound is inside the repost window or null', async () => {
      const beforeEnd = snowflake(BASE + PROXY_REPOST.REPOST_WINDOW_MS - 1);
      expect(await t.judge({ observedMessages: [], upperBound: beforeEnd })).toEqual(DEFERRED);
      expect(mockRecordProxyRepostDeferrals).toHaveBeenLastCalledWith(t.prisma, [
        {
          rowId: 'row',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            deferredMessageId: ORIGINAL,
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
      ]);

      expect(await t.judge({ observedMessages: [], upperBound: null })).toEqual(DEFERRED);
      expect(mockRecordProxyRepostDeferrals).toHaveBeenLastCalledWith(t.prisma, [
        {
          rowId: 'row',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            deferredMessageId: ORIGINAL,
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
      ]);
    });

    it('omits deferredMessageId when discordMessageId[0] is invalid or absent', async () => {
      expect(
        await t.judge({
          rows: [{ id: 'row-invalid-first', discordMessageId: ['not-a-snowflake', ORIGINAL] }],
          observedMessages: [],
          upperBound: null,
        })
      ).toEqual({ kept: [], deferred: ['row-invalid-first'], gone: [] });

      const recorded = mockRecordProxyRepostDeferrals.mock.calls[0][1] as {
        rowId: string;
        deferral: Record<string, unknown>;
      }[];
      expect(recorded).toEqual([
        {
          rowId: 'row-invalid-first',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
      ]);
      expect('deferredMessageId' in recorded[0].deferral).toBe(false);
    });

    it('records candidates and copyMayFollow=true when ownPostIds fails or lookup throws, capping candidateCopyIds', async () => {
      t.findMany.mockRejectedValueOnce(new Error('db down'));
      const manyPosts = Array.from({ length: PROXY_REPOST.DEFERRED_MAX_CANDIDATES + 5 }, (_, i) =>
        post(snowflake(BASE + 100 + i).toString())
      );

      expect(await t.judge({ observedMessages: manyPosts })).toEqual(DEFERRED);
      const recorded = mockRecordProxyRepostDeferrals.mock.calls[0][1] as {
        rowId: string;
        deferral: { candidateCopyIds: string[]; copyMayFollow: boolean };
      }[];
      expect(recorded[0].deferral.candidateCopyIds).toHaveLength(
        PROXY_REPOST.DEFERRED_MAX_CANDIDATES
      );
      expect(recorded[0].deferral.copyMayFollow).toBe(true);

      mockRecordProxyRepostDeferrals.mockClear();
      t.lookup.mockRejectedValueOnce(new Error('boom'));
      expect(await t.judge({ observedMessages: [post(idAt(1))] })).toEqual(DEFERRED);
      expect(mockRecordProxyRepostDeferrals).toHaveBeenCalledWith(t.prisma, [
        {
          rowId: 'row',
          deferral: {
            deferredAt: new Date(NOW).toISOString(),
            deferredMessageId: ORIGINAL,
            candidateCopyIds: [idAt(1)],
            copyMayFollow: true,
          },
        },
      ]);
    });
  });

  describe('which post is a candidate', () => {
    it.each([
      ['newest first', [idAt(5), ORIGINAL]],
      ['newest last', [ORIGINAL, idAt(5)]],
    ])('judges a row by its newest id (%s)', async (_, discordMessageId) => {
      t.lookup.mockResolvedValue(found(idAt(6), idAt(5)));

      const verdicts = await t.judge({
        rows: [{ id: 'row', discordMessageId }],
        observedMessages: [post(idAt(1)), post(idAt(6))],
      });

      expect(verdicts).toEqual(KEPT);
      expect(t.lookup.mock.calls).toEqual([[idAt(6)]]);
    });

    it('takes no post at the row’s own id as a copy', async () => {
      expect(
        await t.judge({
          rows: [{ id: 'row', discordMessageId: [idAt(1)] }],
          observedMessages: [post(idAt(1))],
        })
      ).toEqual(GONE);
      expect(t.lookup).not.toHaveBeenCalled();
    });

    it('asks the posts after the row nearest first, whatever the snapshot order', async () => {
      await t.judge({ observedMessages: [4, 2, 3, 1].map(s => post(idAt(s))) });

      expect(t.lookup.mock.calls).toEqual([[idAt(1)], [idAt(2)], [idAt(3)], [idAt(4)]]);
    });
  });

  describe('the snapshot end', () => {
    it('calls the row gone when the snapshot ends exactly at the copy window end', async () => {
      const end = snowflake(BASE + PROXY_REPOST.REPOST_WINDOW_MS);
      expect(await t.judge({ observedMessages: [], upperBound: end })).toEqual(GONE);
    });

    it('defers when the snapshot ends 1 ms before the copy window end', async () => {
      const beforeEnd = snowflake(BASE + PROXY_REPOST.REPOST_WINDOW_MS - 1);
      expect(await t.judge({ observedMessages: [], upperBound: beforeEnd })).toEqual(DEFERRED);
    });
  });

  describe('our own posts', () => {
    it('reads only the ids of replies holding the candidate ids, up to the limit plus one', async () => {
      await t.judge({ observedMessages: [post(idAt(1))] });

      expect(t.findMany).toHaveBeenCalledWith({
        where: {
          channelId: CHANNEL,
          role: MessageRole.Assistant,
          discordMessageId: { hasSome: [idAt(1)] },
        },
        select: { discordMessageId: true },
        take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP + 1,
      });
    });

    it('keeps judging when exactly the limit of replies hold other ids', async () => {
      const replies = Array.from({ length: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP }, (_, i) => ({
        discordMessageId: [idAt(100 + i)],
      }));
      t.findMany.mockResolvedValueOnce(replies);

      expect(await t.judge()).toEqual(GONE);
      expect(t.lookup.mock.calls).toEqual([[idAt(1)]]);
    });
  });

  describe('moveRowsToCopy', () => {
    it('reads the unmoved rows, locks them in order, and updates only the rows the second read returns', async () => {
      t.findMany
        .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
        .mockResolvedValueOnce([{ id: 'a', discordMessageId: [ORIGINAL] }]);
      const where = {
        channelId: CHANNEL,
        role: MessageRole.User,
        deletedAt: null,
        discordMessageId: { has: ORIGINAL },
        NOT: { discordMessageId: { has: idAt(1) } },
      };

      const moved = await moveRowsToCopy(t.prisma as unknown as PrismaClient, {
        channelId: CHANNEL,
        originalId: ORIGINAL,
        copyId: idAt(1),
      });

      expect(moved).toBe(1);
      expect(t.findMany).toHaveBeenNthCalledWith(1, {
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take: SYNC_LIMITS.MAX_MESSAGE_BATCH,
      });
      expect(lockHistoryRows).toHaveBeenCalledWith(t.prisma, ['a', 'b']);
      expect(t.findMany).toHaveBeenNthCalledWith(2, {
        where: { ...where, id: { in: ['a', 'b'] } },
        select: { id: true, discordMessageId: true },
        take: SYNC_LIMITS.MAX_MESSAGE_BATCH,
      });
      expect(t.update).toHaveBeenCalledTimes(1);
      expect(t.update).toHaveBeenCalledWith({
        where: { id: 'a' },
        data: { discordMessageId: { set: [idAt(1), ORIGINAL] } },
      });
      expect(mockClearProxyRepostDeferrals).toHaveBeenCalledWith(t.prisma, ['a']);
    });
  });

  describe('the info log', () => {
    it('counts the lookups that came back unavailable, and logs no answer', async () => {
      mockLoggerInfo.mockClear();
      t.lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });

      expect(await t.judge({ observedMessages: [post(idAt(1)), post(idAt(2))] })).toEqual(DEFERRED);
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ lookups: 2, lookupsUnavailable: 2, deferredCount: 1 }),
        'Kept missing user messages that were or may have been reposted'
      );
    });

    it('counts no unavailable lookups for a found answer', async () => {
      mockLoggerInfo.mockClear();
      t.lookup.mockResolvedValue(found(idAt(1)));

      expect(await t.judge()).toEqual(KEPT);
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ lookups: 1, lookupsUnavailable: 0, keptCount: 1 }),
        'Kept missing user messages that were or may have been reposted'
      );
    });

    it('does not log info or record deferrals when every row is gone', async () => {
      mockLoggerInfo.mockClear();
      expect(await t.judge({ observedMessages: [] })).toEqual(GONE);
      expect(mockLoggerInfo).not.toHaveBeenCalled();
      expect(mockRecordProxyRepostDeferrals).not.toHaveBeenCalled();
    });
  });
});
