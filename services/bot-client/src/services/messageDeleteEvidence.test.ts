import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Collection, type Client, type Message } from 'discord.js';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import {
  MESSAGE_DELETE_LIMITS,
  computeEvidenceWaitMs,
  fetchEvidenceAndReport,
  pageCoversId,
  type FetchedEvidencePage,
} from './messageDeleteEvidence.js';
import { TimerRegistry } from './rawReporterTimers.js';

const BASE_MS = Date.parse('2026-06-15T12:00:00.000Z');
const sf = (offsetMs: number): string => String(msToSnowflake(BASE_MS + offsetMs));

describe('messageDeleteEvidence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('computeEvidenceWaitMs', () => {
    it('computes remaining wait from receivedAt against REPOST_WINDOW_MS + buffer', () => {
      const id = sf(0);
      expect(computeEvidenceWaitMs(id, BASE_MS + 3_000)).toBe(
        PROXY_REPOST.REPOST_WINDOW_MS + MESSAGE_DELETE_LIMITS.EVIDENCE_WAIT_BUFFER_MS - 3_000
      );
      expect(computeEvidenceWaitMs(id, BASE_MS + 60_000)).toBe(0);
    });
  });

  describe('pageCoversId', () => {
    it('requires id < observedBefore, repost window <= observedBefore, and complete or id >= oldestId', () => {
      const idOld = sf(1_000);
      const idMid = sf(5_000);
      const idNew = sf(10_000);
      const upper = String(msToSnowflake(BASE_MS + 10_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1));
      const incompletePage: FetchedEvidencePage = {
        observedBefore: upper,
        observedBeforeBigInt: BigInt(upper),
        complete: false,
        oldestId: BigInt(idMid),
        messages: [{ discordMessageId: idMid }],
      };

      expect(pageCoversId(incompletePage, idNew)).toBe(true);
      expect(pageCoversId(incompletePage, idMid)).toBe(true);
      expect(pageCoversId(incompletePage, idOld)).toBe(false);

      const completePage: FetchedEvidencePage = { ...incompletePage, complete: true };
      expect(pageCoversId(completePage, idOld)).toBe(true);
    });
  });

  describe('TimerRegistry', () => {
    it('cancels pending sleeps and scheduled callbacks on stop()', async () => {
      const timers = new TimerRegistry();
      const cb = vi.fn();
      timers.schedule(1_000, cb);
      const sleepPromise = timers.sleep(5_000);

      timers.stop();
      expect(await sleepPromise).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('fetchEvidenceAndReport', () => {
    it('reuses a covering page across multiple ids and attaches foreignWebhookMarker without content', async () => {
      const idNew = sf(20_000);
      const idOld = sf(10_000);
      const webhookMsgId = sf(21_000);
      const fetchMock = vi.fn().mockResolvedValue(
        new Collection<string, Message>([
          [
            webhookMsgId,
            {
              id: webhookMsgId,
              content: 'never sent',
              webhookId: 'wh-1',
              applicationId: PLURALKIT_APP_ID,
              client: { user: { id: '999999999999999999' } },
            } as unknown as Message,
          ],
        ])
      );
      const client = {
        channels: {
          cache: new Map([['123456789012345678', { messages: { fetch: fetchMock } }]]),
          fetch: vi.fn(),
        },
      } as unknown as Client;
      const sendReport = vi.fn().mockResolvedValue({ ok: true, data: {} });
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const timers = new TimerRegistry();

      await fetchEvidenceAndReport({
        channelId: '123456789012345678',
        ids: [idOld, idNew],
        receivedAtById: new Map([
          [idOld, BASE_MS + 60_000],
          [idNew, BASE_MS + 60_000],
        ]),
        client,
        sendReport,
        timers,
        logger: logger as unknown as Parameters<typeof fetchEvidenceAndReport>[0]['logger'],
        now: () => BASE_MS + 60_000,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sendReport).toHaveBeenCalledTimes(1);
      const payload = sendReport.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        channelId: '123456789012345678',
        deletedMessageIds: [idNew, idOld],
        evidence: {
          complete: true,
          messages: [
            {
              discordMessageId: webhookMsgId,
              foreignWebhook: { applicationId: PLURALKIT_APP_ID },
            },
          ],
        },
      });
      expect(JSON.stringify(payload)).not.toContain('never sent');
    });

    it('fetches a second page when page 1 is incomplete and does not reach an older id', async () => {
      const olderId = sf(1_000);
      const newestId = sf(200_000);
      const beforePage1 = String(
        msToSnowflake(BASE_MS + 200_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
      );
      const beforePage2 = String(
        msToSnowflake(BASE_MS + 1_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
      );

      // Page 1: full 100-message page (complete: false) whose oldest id is sf(100_000) > olderId.
      const page1Entries: [string, Message][] = Array.from(
        { length: MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT },
        (_, i) => {
          const msgId = sf(100_000 + i * 1_000);
          return [
            msgId,
            {
              id: msgId,
              webhookId: null,
              applicationId: null,
              client: { user: { id: '999999999999999999' } },
            } as unknown as Message,
          ];
        }
      );
      const page2MsgId = sf(500);
      const page2Entries: [string, Message][] = [
        [
          page2MsgId,
          {
            id: page2MsgId,
            webhookId: null,
            applicationId: null,
            client: { user: { id: '999999999999999999' } },
          } as unknown as Message,
        ],
      ];

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Collection<string, Message>(page1Entries))
        .mockResolvedValueOnce(new Collection<string, Message>(page2Entries));
      const client = {
        channels: {
          cache: new Map([['123456789012345678', { messages: { fetch: fetchMock } }]]),
          fetch: vi.fn(),
        },
      } as unknown as Client;
      const sendReport = vi.fn().mockResolvedValue({ ok: true, data: {} });
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const timers = new TimerRegistry();

      await fetchEvidenceAndReport({
        channelId: '123456789012345678',
        ids: [olderId, newestId],
        receivedAtById: new Map([
          [olderId, BASE_MS + 300_000],
          [newestId, BASE_MS + 300_000],
        ]),
        client,
        sendReport,
        timers,
        logger: logger as unknown as Parameters<typeof fetchEvidenceAndReport>[0]['logger'],
        now: () => BASE_MS + 300_000,
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(1, {
        before: beforePage1,
        limit: MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT,
        cache: false,
      });
      expect(fetchMock).toHaveBeenNthCalledWith(2, {
        before: beforePage2,
        limit: MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT,
        cache: false,
      });
      expect(beforePage1).not.toBe(beforePage2);

      expect(sendReport).toHaveBeenCalledTimes(2);
      expect(sendReport).toHaveBeenNthCalledWith(1, {
        channelId: '123456789012345678',
        deletedMessageIds: [newestId],
        evidence: {
          observedBefore: beforePage1,
          complete: false,
          messages: expect.any(Array),
        },
      });
      expect(
        (sendReport.mock.calls[0]?.[0] as { evidence: { messages: unknown[] } }).evidence.messages
      ).toHaveLength(MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT);
      expect(sendReport).toHaveBeenNthCalledWith(2, {
        channelId: '123456789012345678',
        deletedMessageIds: [olderId],
        evidence: {
          observedBefore: beforePage2,
          complete: true,
          messages: [{ discordMessageId: page2MsgId }],
        },
      });
    });

    it('reports an uncovered id once and terminates when its full page oldest message is still newer', async () => {
      const targetId = sf(1_000);
      const observedBefore = String(
        msToSnowflake(BASE_MS + 1_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
      );

      // 100 messages all strictly newer than targetId (and older than observedBefore).
      const fullPageEntries: [string, Message][] = Array.from(
        { length: MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT },
        (_, i) => {
          const msgId = sf(2_000 + i * 50);
          return [
            msgId,
            {
              id: msgId,
              webhookId: null,
              applicationId: null,
              client: { user: { id: '999999999999999999' } },
            } as unknown as Message,
          ];
        }
      );

      const fetchMock = vi.fn().mockResolvedValue(new Collection<string, Message>(fullPageEntries));
      const client = {
        channels: {
          cache: new Map([['123456789012345678', { messages: { fetch: fetchMock } }]]),
          fetch: vi.fn(),
        },
      } as unknown as Client;
      const sendReport = vi.fn().mockResolvedValue({ ok: true, data: {} });
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const timers = new TimerRegistry();

      await fetchEvidenceAndReport({
        channelId: '123456789012345678',
        ids: [targetId],
        receivedAtById: new Map([[targetId, BASE_MS + 60_000]]),
        client,
        sendReport,
        timers,
        logger: logger as unknown as Parameters<typeof fetchEvidenceAndReport>[0]['logger'],
        now: () => BASE_MS + 60_000,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sendReport).toHaveBeenCalledTimes(1);
      expect(sendReport).toHaveBeenCalledWith({
        channelId: '123456789012345678',
        deletedMessageIds: [targetId],
        evidence: {
          observedBefore,
          complete: false,
          messages: expect.any(Array),
        },
      });
      expect(
        (sendReport.mock.calls[0]?.[0] as { evidence: { messages: unknown[] } }).evidence.messages
      ).toHaveLength(MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT);
    });
  });
});
