/**
 * Unit tests for `MessageEditReporter` (raw listener, filtering, per-channel
 * last-wins batching, 100-edit cap, transport retries, young unmatched retry,
 * supersession cancellation, and shutdown cleanup).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Events, type Client } from 'discord.js';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';

const { mockLogger, mockReportEditedMessages } = vi.hoisted(() => ({
  mockLogger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  mockReportEditedMessages: vi.fn(),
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
    reportEditedMessages: mockReportEditedMessages,
  }),
}));

import { MESSAGE_EDIT_LIMITS, registerMessageEditReporter } from './MessageEditReporter.js';

const CHANNEL_A = '123456789012345678';
const CHANNEL_B = '123456789012345679';
const NOW_MS = Date.parse('2026-06-15T12:00:00.000Z');
const EDITED_AT = '2026-06-15T12:00:01.000Z';
const sfOffset = (deltaMs: number): string => String(msToSnowflake(NOW_MS + deltaMs));

function okResponse(overrides?: { updated?: number; unmatched?: string[] }) {
  return {
    ok: true as const,
    status: 200,
    data: {
      updated: overrides?.updated ?? 0,
      unmatched: overrides?.unmatched ?? [],
    },
  };
}

function createFakeClient() {
  const listeners = new Map<string, Set<(packet: unknown) => void>>();
  const on = vi.fn((event: string, fn: (packet: unknown) => void) => {
    const set = listeners.get(event) ?? new Set();
    set.add(fn);
    listeners.set(event, set);
  });
  const off = vi.fn((event: string, fn: (packet: unknown) => void) => {
    listeners.get(event)?.delete(fn);
  });
  const client = { on, off } as unknown as Client;

  const emitRaw = (packet: unknown) => {
    for (const fn of [...(listeners.get(Events.Raw) ?? [])]) {
      fn(packet);
    }
  };

  return { client, emitRaw, on, off };
}

function editPacket(
  channelId: string,
  id: string,
  content: string,
  extra?: Record<string, unknown>
) {
  return {
    t: 'MESSAGE_UPDATE',
    d: {
      channel_id: channelId,
      id,
      content,
      edited_timestamp: EDITED_AT,
      author: { id: '222222222222222222', bot: false },
      ...extra,
    },
  };
}

describe('registerMessageEditReporter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    vi.clearAllMocks();
    mockReportEditedMessages.mockResolvedValue(okResponse({ updated: 1 }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('raw listener, filtering, and lifecycle', () => {
    it('handles MESSAGE_UPDATE in uncached channels and collapses repeated edits last-wins', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);
      const id = sfOffset(-120_000);

      emitRaw(editPacket(CHANNEL_A, id, 'draft one'));
      await vi.advanceTimersByTimeAsync(400);
      emitRaw(editPacket(CHANNEL_A, id, 'final draft'));

      await vi.advanceTimersByTimeAsync(600);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);
      expect(mockReportEditedMessages).toHaveBeenCalledWith({
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: id, content: 'final draft' }],
      });
      handle.stop();
    });

    it('silently ignores embed-only, missing-content, bot, webhook, and unrelated packets', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);
      const id = sfOffset(-120_000);

      emitRaw({ t: 'MESSAGE_CREATE', d: { channel_id: CHANNEL_A, id, content: 'hi' } });
      emitRaw(editPacket(CHANNEL_A, id, 'unfurl', { edited_timestamp: null }));
      emitRaw(editPacket(CHANNEL_A, id, 'unfurl', { edited_timestamp: '' }));
      emitRaw({
        t: 'MESSAGE_UPDATE',
        d: { channel_id: CHANNEL_A, id, edited_timestamp: EDITED_AT },
      });
      emitRaw(editPacket(CHANNEL_A, id, 'bot edit', { author: { id: '333', bot: true } }));
      emitRaw(editPacket(CHANNEL_A, id, 'webhook edit', { webhook_id: '444' }));
      emitRaw(null);
      emitRaw({ t: 'MESSAGE_UPDATE', d: null });
      emitRaw({ t: 'MESSAGE_UPDATE', d: 'not-an-object' });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockReportEditedMessages).not.toHaveBeenCalled();
      expect(mockLogger.warn).not.toHaveBeenCalled();
      handle.stop();
    });

    it('drops malformed snowflake packets with a content-free warn', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket('bad-channel', 'not-an-id', 'secret-user-message'));

      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockReportEditedMessages).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { eventType: 'MESSAGE_UPDATE' },
        'Dropping malformed message edit packet'
      );
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('secret-user-message');
      handle.stop();
    });

    it('detaches the raw listener and cancels pending timers on stop()', async () => {
      const { client, emitRaw, off } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, sfOffset(-10_000), 'cancelled edit'));
      handle.stop();

      expect(off).toHaveBeenCalledWith(Events.Raw, expect.any(Function));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mockReportEditedMessages).not.toHaveBeenCalled();

      emitRaw(editPacket(CHANNEL_A, sfOffset(-5_000), 'after stop'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockReportEditedMessages).not.toHaveBeenCalled();
    });
  });

  describe('per-channel batching and 100-edit cap', () => {
    it('isolates channels and flushes immediately at MAX_BATCH_EDITS', async () => {
      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);
      const ids = Array.from({ length: MESSAGE_EDIT_LIMITS.MAX_BATCH_EDITS }, (_, i) =>
        sfOffset(-200_000 + i * 10)
      );
      const idB = sfOffset(-150_000);

      emitRaw(editPacket(CHANNEL_B, idB, 'channel b'));
      for (const [idx, id] of ids.entries()) {
        emitRaw(editPacket(CHANNEL_A, id, `edit ${idx}`));
      }

      // CHANNEL_A hit 100 and flushed immediately; CHANNEL_B still waits for 1s timer.
      await Promise.resolve();
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);
      expect(mockReportEditedMessages).toHaveBeenCalledWith({
        channelId: CHANNEL_A,
        edits: ids.map((id, idx) => ({ discordMessageId: id, content: `edit ${idx}` })),
      });

      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportEditedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_B,
        edits: [{ discordMessageId: idB, content: 'channel b' }],
      });
      handle.stop();
    });
  });

  describe('retries and supersession', () => {
    it('retries transient 5xx failures and fails soft on 404', async () => {
      mockReportEditedMessages
        .mockResolvedValueOnce({ ok: false, kind: 'http', status: 503, error: 'unavailable' })
        .mockResolvedValueOnce({ ok: false, kind: 'http', status: 502, error: 'bad gateway' })
        .mockResolvedValueOnce(okResponse({ updated: 1 }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);
      const id1 = sfOffset(-120_000);

      emitRaw(editPacket(CHANNEL_A, id1, 'retry me'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      await vi.advanceTimersByTimeAsync(500 + 1_000);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(3);

      mockReportEditedMessages.mockClear();
      mockReportEditedMessages.mockResolvedValueOnce({
        ok: false,
        kind: 'http',
        status: 404,
        error: 'not found',
      });
      emitRaw(editPacket(CHANNEL_A, sfOffset(-110_000), 'rolling deploy'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: CHANNEL_A,
          count: 1,
          status: 404,
          attempts: 1,
        }),
        'Failed to report edited messages to gateway'
      );
      handle.stop();
    });

    it('retries young unmatched ids (<60s) once after 10s and skips old unmatched ids (>=60s)', async () => {
      const youngId = sfOffset(-30_000);
      const oldId = sfOffset(-60_000);
      mockReportEditedMessages
        .mockResolvedValueOnce(okResponse({ unmatched: [youngId, oldId] }))
        .mockResolvedValueOnce(okResponse({ unmatched: [youngId] }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, youngId, 'young edit'));
      emitRaw(editPacket(CHANNEL_A, oldId, 'old edit'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_DELAY_MS - 1);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportEditedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: youngId, content: 'young edit' }],
      });

      // Never retries a second time.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('cancels a sleeping unmatched retry when a newer edit arrives for the same id', async () => {
      const youngId = sfOffset(-20_000);
      mockReportEditedMessages
        .mockResolvedValueOnce(okResponse({ unmatched: [youngId] }))
        .mockResolvedValueOnce(okResponse({ updated: 1 }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, youngId, 'older text'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      // 5s into the 10s retry sleep, a newer edit arrives and flushes 1s later.
      await vi.advanceTimersByTimeAsync(5_000);
      emitRaw(editPacket(CHANNEL_A, youngId, 'newer text'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportEditedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: youngId, content: 'newer text' }],
      });

      // When the original 10s retry sleep finishes, it must NOT send 'older text'.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      handle.stop();
    });

    it('skips scheduling a young unmatched retry when a newer edit arrived while the first request was in flight', async () => {
      const youngId = sfOffset(-20_000);
      let resolveFirst: ((value: ReturnType<typeof okResponse>) => void) | undefined;
      mockReportEditedMessages
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockResolvedValueOnce(okResponse({ updated: 1 }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, youngId, 'older text'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      // Newer edit arrives while the first request is still pending.
      emitRaw(editPacket(CHANNEL_A, youngId, 'newer text'));

      resolveFirst?.(okResponse({ unmatched: [youngId] }));
      await Promise.resolve();
      await Promise.resolve();

      // Advance past both batch flush (1s) and unmatched retry delay (10s):
      // only 'newer text' is sent, never a late retry of 'older text'.
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_DELAY_MS + 1_000);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportEditedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: youngId, content: 'newer text' }],
      });
      handle.stop();
    });

    it('skips resending stale content on 5xx retry backoff once a newer edit supersedes it', async () => {
      const id = sfOffset(-120_000);
      mockReportEditedMessages
        .mockResolvedValueOnce({ ok: false, kind: 'http', status: 503, error: 'unavailable' })
        .mockResolvedValueOnce(okResponse({ updated: 1 }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, id, 'older text'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      // Newer edit arrives during the 500ms retry backoff of batch 1.
      emitRaw(editPacket(CHANNEL_A, id, 'newer text'));
      await vi.advanceTimersByTimeAsync(500);
      // Batch 1 retry saw its id superseded and skipped the HTTP call.
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      expect(mockReportEditedMessages).toHaveBeenLastCalledWith({
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: id, content: 'newer text' }],
      });
      handle.stop();
    });

    it('serializes overlapping batches per channel so an earlier batch finishes before a later one sends', async () => {
      const id1 = sfOffset(-120_000);
      const id2 = sfOffset(-119_000);
      let resolveFirst: ((value: ReturnType<typeof okResponse>) => void) | undefined;
      mockReportEditedMessages
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveFirst = resolve;
            })
        )
        .mockResolvedValueOnce(okResponse({ updated: 1 }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, id1, 'first'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      // Second batch flushes while first request is still pending.
      emitRaw(editPacket(CHANNEL_A, id2, 'second'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      // Once first settles, second runs immediately in order.
      resolveFirst?.(okResponse({ updated: 1 }));
      await vi.waitFor(() => {
        expect(mockReportEditedMessages).toHaveBeenCalledTimes(2);
      });
      expect(mockReportEditedMessages).toHaveBeenNthCalledWith(1, {
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: id1, content: 'first' }],
      });
      expect(mockReportEditedMessages).toHaveBeenNthCalledWith(2, {
        channelId: CHANNEL_A,
        edits: [{ discordMessageId: id2, content: 'second' }],
      });
      handle.stop();
    });

    it('catches and logs unexpected rejections from reportEditedMessages', async () => {
      mockReportEditedMessages.mockRejectedValueOnce(new Error('socket exploded'));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, sfOffset(-120_000), 'boom'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: CHANNEL_A, count: 1 }),
        'Unexpected error reporting edited messages to gateway'
      );
      handle.stop();
    });

    it('cancels a sleeping unmatched retry when stop() is called', async () => {
      const youngId = sfOffset(-20_000);
      mockReportEditedMessages.mockResolvedValueOnce(okResponse({ unmatched: [youngId] }));

      const { client, emitRaw } = createFakeClient();
      const handle = registerMessageEditReporter(client);

      emitRaw(editPacket(CHANNEL_A, youngId, 'young edit'));
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);

      handle.stop();
      await vi.advanceTimersByTimeAsync(MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_DELAY_MS + 1_000);
      expect(mockReportEditedMessages).toHaveBeenCalledTimes(1);
    });
  });
});
