import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Collection, type Client, type Message } from 'discord.js';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import {
  MESSAGE_DELETE_LIMITS,
  TimerRegistry,
  computeEvidenceWaitMs,
  fetchEvidenceAndReport,
  pageCoversId,
  type FetchedEvidencePage,
} from './messageDeleteEvidence.js';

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
  });
});
