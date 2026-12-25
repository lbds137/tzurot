/**
 * Live Discord message-delete reporter (`MESSAGE_DELETE` / `MESSAGE_DELETE_BULK`).
 *
 * Listens on `Events.Raw` rather than `Events.MessageDelete` /
 * `Events.MessageDeleteBulk` because discord.js 14.28.1 drops delete events in
 * uncached DM channels and threads (raw delete packets omit `type` and
 * `recipients`, and bulk reads cache only). Opportunistic sync remains the
 * backstop for deletes missed during restarts, outages, or unreadable channels.
 *
 * Pinned in `MessageDeleteReporter.test.ts`.
 */

import { Events, type Client } from 'discord.js';
import { z } from 'zod';
import type { GatewayResult } from '@tzurot/clients';
import {
  DiscordSnowflakeSchema,
  type ReportDeletedMessagesRequest,
  type ReportDeletedMessagesResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import { getServiceClient } from '../utils/gatewayClients.js';
import {
  REPORT_MAX_ATTEMPTS,
  REPORT_RETRY_BASE_DELAY_MS,
  withGatewayRetry,
} from '../utils/gatewayRetry.js';
import {
  MESSAGE_DELETE_LIMITS,
  TimerRegistry,
  fetchEvidenceAndReport,
} from './messageDeleteEvidence.js';

const logger = createLogger('MessageDeleteReporter');

/**
 * Narrow raw-gateway emitter shape (matching `GatewayWatchdog.ts`), because
 * discord.js omits `raw` from `ClientEvents`.
 */
interface RawGatewayEmitter {
  on(event: string, listener: (packet: unknown) => void): unknown;
  off(event: string, listener: (packet: unknown) => void): unknown;
}

const MessageDeletePayloadSchema = z.object({
  channel_id: DiscordSnowflakeSchema,
  id: DiscordSnowflakeSchema,
});

const MessageDeleteBulkPayloadSchema = z.object({
  channel_id: DiscordSnowflakeSchema,
  ids: z.array(DiscordSnowflakeSchema).min(1),
});

interface ChannelBatch {
  ids: Map<string, number>;
  timer: NodeJS.Timeout;
}

export interface MessageDeleteReporterHandle {
  /** Detach the raw listener and cancel all pending batch, retry, and wait timers. */
  stop(): void;
}

export interface MessageDeleteReporterDeps {
  reportDeletedMessages?: (
    input: ReportDeletedMessagesRequest
  ) => Promise<GatewayResult<ReportDeletedMessagesResponse>>;
  now?: () => number;
}

function parseDeletePacket(packet: unknown): { channelId: string; ids: string[] } | null {
  if (typeof packet !== 'object' || packet === null) {
    return null;
  }
  const { t, d } = packet as { t?: unknown; d?: unknown };
  if (t !== 'MESSAGE_DELETE' && t !== 'MESSAGE_DELETE_BULK') {
    return null;
  }
  if (t === 'MESSAGE_DELETE') {
    const parsed = MessageDeletePayloadSchema.safeParse(d);
    if (!parsed.success) {
      logger.warn({ eventType: t }, 'Dropping malformed message delete packet');
      return null;
    }
    return { channelId: parsed.data.channel_id, ids: [parsed.data.id] };
  }
  const parsed = MessageDeleteBulkPayloadSchema.safeParse(d);
  if (!parsed.success) {
    logger.warn({ eventType: t }, 'Dropping malformed message delete packet');
    return null;
  }
  return { channelId: parsed.data.channel_id, ids: parsed.data.ids };
}

class MessageDeleteReporter {
  private readonly timers = new TimerRegistry();
  private readonly batches = new Map<string, ChannelBatch>();
  private readonly rawEmitter: RawGatewayEmitter;
  private readonly onRaw: (packet: unknown) => void;

  constructor(
    private readonly client: Client,
    private readonly reportFn: (
      input: ReportDeletedMessagesRequest
    ) => Promise<GatewayResult<ReportDeletedMessagesResponse>>,
    private readonly now: () => number
  ) {
    this.rawEmitter = client;
    this.onRaw = (packet: unknown): void => {
      try {
        if (this.timers.isStopped()) {
          return;
        }
        const parsed = parseDeletePacket(packet);
        if (parsed !== null) {
          this.enqueue(parsed.channelId, parsed.ids);
        }
      } catch (err) {
        logger.warn({ err }, 'Unexpected error handling raw gateway packet');
      }
    };
    this.rawEmitter.on(Events.Raw, this.onRaw);
  }

  stop(): void {
    this.rawEmitter.off(Events.Raw, this.onRaw);
    for (const batch of this.batches.values()) {
      this.timers.clear(batch.timer);
    }
    this.batches.clear();
    this.timers.stop();
  }

  private async sendWithRetry(
    payload: ReportDeletedMessagesRequest
  ): Promise<GatewayResult<ReportDeletedMessagesResponse> | null> {
    if (this.timers.isStopped()) {
      return null;
    }
    try {
      const { result, attempts } = await withGatewayRetry(() => this.reportFn(payload), {
        maxAttempts: REPORT_MAX_ATTEMPTS,
        baseDelayMs: REPORT_RETRY_BASE_DELAY_MS,
        operation: 'reporting deleted messages',
        context: {
          channelId: payload.channelId,
          count: payload.deletedMessageIds.length,
        },
      });
      if (!result.ok) {
        logger.warn(
          {
            channelId: payload.channelId,
            count: payload.deletedMessageIds.length,
            kind: result.kind,
            status: result.status,
            attempts,
          },
          'Failed to report deleted messages to gateway'
        );
      }
      return result;
    } catch (err) {
      logger.warn(
        { err, channelId: payload.channelId, count: payload.deletedMessageIds.length },
        'Unexpected error reporting deleted messages to gateway'
      );
      return null;
    }
  }

  private dispatchEvidence(
    channelId: string,
    ids: readonly string[],
    receivedAtById: ReadonlyMap<string, number>
  ): void {
    void fetchEvidenceAndReport({
      channelId,
      ids,
      receivedAtById,
      client: this.client,
      sendReport: payload => this.sendWithRetry(payload),
      timers: this.timers,
      logger,
      now: this.now,
    }).catch((err: unknown) => {
      logger.warn({ err, channelId }, 'Unexpected error fetching live-delete evidence');
    });
  }

  private async retryYoungUnmatched(
    channelId: string,
    youngIds: readonly string[],
    receivedAtById: ReadonlyMap<string, number>
  ): Promise<void> {
    if (!(await this.timers.sleep(MESSAGE_DELETE_LIMITS.UNMATCHED_RETRY_DELAY_MS))) {
      return;
    }
    const result = await this.sendWithRetry({
      channelId,
      deletedMessageIds: [...youngIds],
    });
    if (result === null || !result.ok || this.timers.isStopped()) {
      return;
    }
    if (result.data.needsEvidence.length > 0) {
      this.dispatchEvidence(channelId, result.data.needsEvidence, receivedAtById);
    }
  }

  private async flushBatch(channelId: string, idsMap: Map<string, number>): Promise<void> {
    if (this.timers.isStopped() || idsMap.size === 0) {
      return;
    }
    const result = await this.sendWithRetry({
      channelId,
      deletedMessageIds: [...idsMap.keys()],
    });
    if (result === null || !result.ok || this.timers.isStopped()) {
      return;
    }

    if (result.data.needsEvidence.length > 0) {
      this.dispatchEvidence(channelId, result.data.needsEvidence, idsMap);
    }

    const youngUnmatched = result.data.unmatched.filter(id => {
      const receivedAt = idsMap.get(id);
      if (receivedAt === undefined) {
        return false;
      }
      return (
        receivedAt - snowflakeToMs(BigInt(id)) < MESSAGE_DELETE_LIMITS.UNMATCHED_RETRY_MAX_AGE_MS
      );
    });
    if (youngUnmatched.length > 0) {
      void this.retryYoungUnmatched(channelId, youngUnmatched, idsMap).catch((err: unknown) => {
        logger.warn({ err, channelId }, 'Unexpected error retrying unmatched delete ids');
      });
    }
  }

  private flushOpenBatch(channelId: string): void {
    const batch = this.batches.get(channelId);
    if (batch === undefined) {
      return;
    }
    this.timers.clear(batch.timer);
    this.batches.delete(channelId);
    void this.flushBatch(channelId, batch.ids).catch((err: unknown) => {
      logger.warn({ err, channelId }, 'Unexpected error flushing deleted message batch');
    });
  }

  private enqueue(channelId: string, incomingIds: readonly string[]): void {
    const receivedAt = this.now();
    for (const id of incomingIds) {
      let batch = this.batches.get(channelId);
      if (batch === undefined) {
        const timer = this.timers.schedule(MESSAGE_DELETE_LIMITS.BATCH_FLUSH_MS, () => {
          this.flushOpenBatch(channelId);
        });
        batch = { ids: new Map<string, number>(), timer };
        this.batches.set(channelId, batch);
      }
      if (!batch.ids.has(id)) {
        batch.ids.set(id, receivedAt);
      }
      if (batch.ids.size >= MESSAGE_DELETE_LIMITS.MAX_BATCH_IDS) {
        this.flushOpenBatch(channelId);
      }
    }
  }
}

/**
 * Subscribe to raw Discord `MESSAGE_DELETE` and `MESSAGE_DELETE_BULK` gateway
 * dispatches, batch per channel, and report them to api-gateway.
 */
export function registerMessageDeleteReporter(
  client: Client,
  deps?: MessageDeleteReporterDeps
): MessageDeleteReporterHandle {
  const reportFn =
    deps?.reportDeletedMessages ??
    ((input: ReportDeletedMessagesRequest) => getServiceClient().reportDeletedMessages(input));
  const now = deps?.now ?? (() => Date.now());
  const reporter = new MessageDeleteReporter(client, reportFn, now);
  return { stop: () => reporter.stop() };
}
