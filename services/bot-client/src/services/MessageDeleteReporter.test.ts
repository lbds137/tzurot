/**
 * Unit tests for `MessageDeleteReporter` (T1 listener, T2 batching, unmatched
 * & transport retries, T7 evidence fetch failure, evidence wait & page reuse).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Collection, Events, type Client, type Message } from 'discord.js';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';

const { mockLogger, mockReportDeletedMessages } = vi.hoisted(() => ({
  mockLogger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  mockReportDeletedMessages: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('../utils/gatewayClients.js', () => ({
  getServiceClient: () => ({
    reportDeletedMessages: mockReportDeletedMessages,
  }),
}));

import { registerMessageDeleteReporter } from './MessageDeleteReporter.js';
import { MESSAGE_DELETE_LIMITS } from './messageDeleteEvidence.js';

const CHANNEL_A = '123456789012345678';
const CHANNEL_B = '123456789012345679';
const NOW_MS = Date.parse('2026-06-15T12:00:00.000Z');
const sfOffset = (deltaMs: number): string => String(msToSnowflake(NOW_MS + deltaMs));

function okResponse(overrides?: {
  forgotten?: number;
  needsEvidence?: string[];
  deferred?: string[];
  unmatched?: string[];
}) {
  return {
    ok: true as const,
    status: 200,
    data: {
      forgotten: overrides?.forgotten ?? 0,
      needsEvidence: overrides?.needsEvidence ?? [],
      deferred: overrides?.deferred ?? [],
      unmatched: overrides?.unmatched ?? [],
    },
  };
}

function createFakeClient(opts?: {
  cachedChannels?: Map<string, unknown>;
  fetchChannel?: (id: string) => Promise<unknown>;
}) {
  const listeners = new Map<string, Set<(packet: unknown) => void>>();
  const on = vi.fn((event: string, fn: (packet: unknown) => void) => {
    const set = listeners.get(event) ?? new Set();
    set.add(fn);
    listeners.set(event, set);
  });
  const off = vi.fn((event: string, fn: (packet: unknown) => void) => {
    listeners.get(event)?.delete(fn);
  });
  const client = {
    on,
    off,
    channels: {
      cache: opts?.cachedChannels ?? new Map(),
      fetch: vi.fn(opts?.fetchChannel ?? (async () => null)),
    },
  } as unknown as Client;

  const emitRaw = (packet: unknown) => {
    for (const fn of [...(listeners.get(Events.Raw) ?? [])]) {
      fn(packet);
    }
  };

  return { client, emitRaw, on, off };
}

describe('registerMessageDeleteReporter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    vi.clearAllMocks();
    mockReportDeletedMessages.mockResolvedValue(okResponse({ forgotten: 1 }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('T1: raw gateway listener & lifecycle', () => {
    it('handles MESSAGE_DELETE and MESSAGE_DELETE_BULK even for an uncached channel', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);
      const id1 = sfOffset(-120_000);
      const id2 = sfOffset(-119_000);
      const id3 = sfOffset(-118_000);

      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: id1 } });
      emitRaw({ t: 'MESSAGE_DELETE_BULK', d: { channel_id: CHANNEL_A, ids: [id2, id3] } });

      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);

      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(mockReportDeletedMessages).toHaveBeenCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: [id1, id2, id3],
      });
      handle.stop();
    });

    it('drops malformed delete packets with a warn carrying no packet payload and ignores unrelated packets', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);

      emitRaw({ t: 'MESSAGE_CREATE', d: { channel_id: CHANNEL_A, id: sfOffset(-1_000) } });
      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: 'bad', id: 'secret-content-value' } });
      emitRaw({ t: 'MESSAGE_DELETE_BULK', d: { channel_id: CHANNEL_A, ids: [] } });
      emitRaw(null);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(mockReportDeletedMessages).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledTimes(2);
      for (const call of mockLogger.warn.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('secret-content-value');
      }
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { eventType: 'MESSAGE_DELETE' },
        expect.any(String)
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { eventType: 'MESSAGE_DELETE_BULK' },
        expect.any(String)
      );
      handle.stop();
    });

    it('detaches the raw listener and cancels pending timers on stop()', async () => {
      const { client, emitRaw, off } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);

      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: sfOffset(-10_000) } });
      handle.stop();

      expect(off).toHaveBeenCalledWith(Events.Raw, expect.any(Function));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockReportDeletedMessages).not.toHaveBeenCalled();

      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: sfOffset(-5_000) } });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockReportDeletedMessages).not.toHaveBeenCalled();
    });
  });

  describe('T2: per-channel batching, deduplication, and 100-id cap', () => {
    it('flushes 1s after the first id, deduplicates repeated ids, and isolates channels', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);
      const idA1 = sfOffset(-120_000);
      const idA2 = sfOffset(-119_000);
      const idB1 = sfOffset(-118_000);

      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: idA1 } });
      await vi.advanceTimersByTimeAsync(500);
      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: idA1 } });
      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: idA2 } });
      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_B, id: idB1 } });

      // At 1000ms from A's first id: A flushes, B is still waiting (only 500ms elapsed).
      await vi.advanceTimersByTimeAsync(500);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(mockReportDeletedMessages).toHaveBeenCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: [idA1, idA2],
      });

      // Another 500ms later: B flushes.
      await vi.advanceTimersByTimeAsync(500);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportDeletedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_B,
        deletedMessageIds: [idB1],
      });
      handle.stop();
    });

    it('flushes immediately at 100 unique ids and chunks >100 bulk packets', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);
      const ids = Array.from({ length: 125 }, (_, i) => sfOffset(-200_000 + i * 10));

      emitRaw({ t: 'MESSAGE_DELETE_BULK', d: { channel_id: CHANNEL_A, ids } });
      // First 100 flush immediately without advancing timers.
      await Promise.resolve();
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(mockReportDeletedMessages).toHaveBeenCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: ids.slice(0, 100),
      });

      // Remaining 25 flush after the 1s batch timer.
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportDeletedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: ids.slice(100),
      });
      handle.stop();
    });
  });

  describe('retries (unmatched & transport 5xx)', () => {
    it('retries an unmatched id <60s old once after 10s, drops if still unmatched, and never retries >=60s old', async () => {
      const youngId = sfOffset(-30_000);
      const oldId = sfOffset(-60_000);
      mockReportDeletedMessages
        .mockResolvedValueOnce(okResponse({ unmatched: [youngId, oldId] }))
        .mockResolvedValueOnce(okResponse({ unmatched: [youngId] }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);

      emitRaw({ t: 'MESSAGE_DELETE_BULK', d: { channel_id: CHANNEL_A, ids: [youngId, oldId] } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);

      // Before 10s elapses, no retry yet.
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.UNMATCHED_RETRY_DELAY_MS - 1);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);

      // At 10s: only youngId is retried once.
      await vi.advanceTimersByTimeAsync(1);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportDeletedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: [youngId],
      });

      // Still unmatched after retry -> never retried a second time.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('fetches absence evidence when a retried young unmatched id returns in needsEvidence', async () => {
      // 30s old at receipt -> already past REPOST_WINDOW_MS + 2s on retry (waitMs = 0).
      const youngId = sfOffset(-30_000);
      const messagesFetch = vi.fn().mockResolvedValue(new Collection<string, Message>());
      mockReportDeletedMessages
        .mockResolvedValueOnce(okResponse({ unmatched: [youngId] }))
        .mockResolvedValueOnce(okResponse({ needsEvidence: [youngId] }))
        .mockResolvedValueOnce(okResponse({ forgotten: 1 }));

      const { client, emitRaw } = createFakeClient({
        cachedChannels: new Map([[CHANNEL_A, { messages: { fetch: messagesFetch } }]]),
      });
      const handle = registerMessageDeleteReporter(client);

      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: youngId } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(messagesFetch).not.toHaveBeenCalled();

      // At 10s retry: gateway asks for evidence -> triggers Discord fetch + 3rd report.
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.UNMATCHED_RETRY_DELAY_MS);
      const expectedBefore = String(
        msToSnowflake(NOW_MS - 30_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
      );
      expect(messagesFetch).toHaveBeenCalledTimes(1);
      expect(messagesFetch).toHaveBeenCalledWith({
        before: expectedBefore,
        limit: MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT,
        cache: false,
      });
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(3);
      expect(mockReportDeletedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: [youngId],
        evidence: {
          observedBefore: expectedBefore,
          complete: true,
          messages: [],
        },
      });
      handle.stop();
    });

    it('retries transient 5xx transport failures up to 3 attempts via withGatewayRetry', async () => {
      mockReportDeletedMessages
        .mockResolvedValueOnce({ ok: false, kind: 'http', status: 503, error: 'unavailable' })
        .mockResolvedValueOnce({ ok: false, kind: 'http', status: 502, error: 'bad gateway' })
        .mockResolvedValueOnce(okResponse({ forgotten: 1 }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageDeleteReporter(client);
      const id = sfOffset(-120_000);

      emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      await vi.advanceTimersByTimeAsync(500 + 1_000);

      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(3);
      handle.stop();
    });
  });

  describe('T7 & evidence fetch: wait, page reuse, foreignWebhookMarker, and failure rule', () => {
    it('T7: logs ONE info line and sends NO second request when channel fetch or messages.fetch fails or channel is non-text', async () => {
      const oldId = sfOffset(-120_000);

      // Case 1: channels.fetch rejects
      mockReportDeletedMessages.mockResolvedValueOnce(okResponse({ needsEvidence: [oldId] }));
      const failChannel = createFakeClient({
        fetchChannel: async () => {
          throw new Error('Missing Access');
        },
      });
      const h1 = registerMessageDeleteReporter(failChannel.client);
      failChannel.emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: oldId } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledWith(
        { channelId: CHANNEL_A, count: 1 },
        expect.any(String)
      );
      h1.stop();

      // Case 2: non-text channel (no messages manager)
      vi.clearAllMocks();
      mockReportDeletedMessages.mockResolvedValueOnce(okResponse({ needsEvidence: [oldId] }));
      const nonText = createFakeClient({
        fetchChannel: async () => ({ id: CHANNEL_A, type: 4 }),
      });
      const h2 = registerMessageDeleteReporter(nonText.client);
      nonText.emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: oldId } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      h2.stop();

      // Case 3: messages.fetch throws
      vi.clearAllMocks();
      mockReportDeletedMessages.mockResolvedValueOnce(okResponse({ needsEvidence: [oldId] }));
      const failMsgs = createFakeClient({
        cachedChannels: new Map([
          [
            CHANNEL_A,
            {
              messages: {
                fetch: vi.fn().mockRejectedValue(new Error('Missing ReadMessageHistory')),
              },
            },
          ],
        ]),
      });
      const h3 = registerMessageDeleteReporter(failMsgs.client);
      failMsgs.emitRaw({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_A, id: oldId } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      h3.stop();
    });

    it('waits REPOST_WINDOW_MS + 2s from receivedAt for a young needsEvidence id, fetches immediately for an old id, sorts newest first, reuses covering page, and applies foreignWebhookMarker', async () => {
      const youngId = sfOffset(-3_000); // 3s old at receipt -> wait = 10s + 2s - 3s = 9s
      const olderId = sfOffset(-8_000);
      const copyId = sfOffset(-2_000);

      mockReportDeletedMessages
        .mockResolvedValueOnce(okResponse({ needsEvidence: [olderId, youngId] }))
        .mockResolvedValueOnce(okResponse({ forgotten: 2 }));

      const messagesFetch = vi.fn().mockResolvedValue(
        new Collection<string, Message>([
          [
            copyId,
            {
              id: copyId,
              content: 'proxy copy content must not be sent',
              webhookId: 'wh-99',
              applicationId: PLURALKIT_APP_ID,
              client: { user: { id: '999999999999999999' } },
            } as unknown as Message,
          ],
        ])
      );
      const { client, emitRaw } = createFakeClient({
        cachedChannels: new Map([[CHANNEL_A, { messages: { fetch: messagesFetch } }]]),
      });
      const handle = registerMessageDeleteReporter(client);

      emitRaw({ t: 'MESSAGE_DELETE_BULK', d: { channel_id: CHANNEL_A, ids: [olderId, youngId] } });
      await vi.advanceTimersByTimeAsync(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS);

      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(1);
      // Still waiting for youngId's REPOST_WINDOW_MS + 2s - 3s = 9s delay
      await vi.advanceTimersByTimeAsync(8_999);
      expect(messagesFetch).not.toHaveBeenCalled();

      // At 9_000ms: fetches ONE page before S(youngId), which covers both youngId and olderId
      await vi.advanceTimersByTimeAsync(1);
      const expectedBefore = String(
        msToSnowflake(NOW_MS - 3_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
      );
      expect(messagesFetch).toHaveBeenCalledTimes(1);
      expect(messagesFetch).toHaveBeenCalledWith({
        before: expectedBefore,
        limit: 100,
        cache: false,
      });
      expect(mockReportDeletedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportDeletedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        deletedMessageIds: [youngId, olderId],
        evidence: {
          observedBefore: expectedBefore,
          complete: true,
          messages: [
            {
              discordMessageId: copyId,
              foreignWebhook: { applicationId: PLURALKIT_APP_ID },
            },
          ],
        },
      });
      handle.stop();
    });
  });
});
