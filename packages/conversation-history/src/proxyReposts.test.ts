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

vi.mock('./lockHistoryRows.js', () => ({ lockHistoryRows: vi.fn() }));

import { judgeMissingUserRows, type SettledCopy } from './proxyReposts.js';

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
  return { judge, lookup, findMany, update, $transaction, settled };
}

const GONE = { kept: [], deferred: [], gone: ['row'] };
const DEFERRED = { kept: [], deferred: ['row'], gone: [] };
const KEPT = { kept: ['row'], deferred: [], gone: [] };

describe('judgeMissingUserRows', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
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
    });

    it('when the move fails', async () => {
      t.lookup.mockResolvedValue(found(idAt(1)));
      t.$transaction.mockRejectedValue(new Error('lock timeout'));
      expect(await t.judge()).toEqual(DEFERRED);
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
});
