/**
 * Live Discord message-edit reporter (`MESSAGE_UPDATE`).
 *
 * Listens on `Events.Raw` rather than `Events.MessageUpdate` because
 * discord.js 14.28.1 drops update events in uncached DM channels and threads
 * (`MessageUpdateAction` returns `{}` when `getChannel` finds none).
 *
 * Filters out non-user edits before sending anything to the gateway:
 * embed unfurls / pin / flag updates (missing `content` or `edited_timestamp`),
 * bot authors (`author.bot === true`), and webhooks (`webhook_id` present,
 * including our own Edit Response writes and PluralKit copies).
 *
 * Never logs message content. Opportunistic sync remains the backstop for
 * edits missed during restarts, outages, or rolling deploys.
 */

import { Events, type Client } from 'discord.js';
import { z } from 'zod';
import type { GatewayResult } from '@tzurot/clients';
import {
  DiscordSnowflakeSchema,
  type ReportEditedMessagesRequest,
  type ReportEditedMessagesResponse,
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
  TimerRegistry,
  attachRawPacketListener,
  clearOpenBatches,
  takeOpenBatch,
  type RawGatewayEmitter,
} from './rawReporterTimers.js';

const logger = createLogger('MessageEditReporter');

export const MESSAGE_EDIT_LIMITS = {
  /** Delay after the first edit arrives in an open channel batch before flushing (ms). */
  BATCH_FLUSH_MS: 1_000,
  /** Maximum unique message ids per gateway edit-report request (matches schema max). */
  MAX_BATCH_EDITS: 100,
  /** Maximum message age at receipt for scheduling a single unmatched retry (ms). */
  UNMATCHED_RETRY_MAX_AGE_MS: 60_000,
  /** Wait before retrying young unmatched edits once (ms). */
  UNMATCHED_RETRY_DELAY_MS: 10_000,
} as const;

const MessageEditIdsSchema = z.object({
  channel_id: DiscordSnowflakeSchema,
  id: DiscordSnowflakeSchema,
});

interface PendingEditEntry {
  content: string;
  receivedAt: number;
}

interface ChannelEditBatch {
  edits: Map<string, PendingEditEntry>;
  timer: NodeJS.Timeout;
}

export interface MessageEditReporterHandle {
  /** Detach the raw listener and cancel all pending batch and retry timers. */
  stop(): void;
}

export interface MessageEditReporterDeps {
  reportEditedMessages?: (
    input: ReportEditedMessagesRequest
  ) => Promise<GatewayResult<ReportEditedMessagesResponse>>;
  now?: () => number;
}

function isBotOrWebhookPayload(d: Record<string, unknown>): boolean {
  if (typeof d.webhook_id === 'string' && d.webhook_id.length > 0) {
    return true;
  }
  const author = d.author;
  return (
    typeof author === 'object' && author !== null && (author as { bot?: unknown }).bot === true
  );
}

function parseEditPacket(
  packet: unknown
): { channelId: string; id: string; content: string } | null {
  if (typeof packet !== 'object' || packet === null) {
    return null;
  }
  const { t, d } = packet as { t?: unknown; d?: unknown };
  if (t !== 'MESSAGE_UPDATE' || typeof d !== 'object' || d === null) {
    return null;
  }
  const record = d as Record<string, unknown>;
  // Embed unfurls, pin toggles, and flag updates omit `content` or send
  // `edited_timestamp: null` — silently ignore without warning or HTTP call.
  if (
    typeof record.content !== 'string' ||
    typeof record.edited_timestamp !== 'string' ||
    record.edited_timestamp.length === 0
  ) {
    return null;
  }
  if (isBotOrWebhookPayload(record)) {
    return null;
  }
  const parsed = MessageEditIdsSchema.safeParse(record);
  if (!parsed.success) {
    logger.warn({ eventType: t }, 'Dropping malformed message edit packet');
    return null;
  }
  return {
    channelId: parsed.data.channel_id,
    id: parsed.data.id,
    content: record.content,
  };
}

class MessageEditReporter {
  private readonly timers = new TimerRegistry();
  private readonly batches = new Map<string, ChannelEditBatch>();
  private readonly retryTokens = new Map<string, symbol>();
  private readonly rawEmitter: RawGatewayEmitter;
  private readonly onRaw: (packet: unknown) => void;

  constructor(
    client: Client,
    private readonly reportFn: (
      input: ReportEditedMessagesRequest
    ) => Promise<GatewayResult<ReportEditedMessagesResponse>>,
    private readonly now: () => number
  ) {
    this.rawEmitter = client;
    this.onRaw = attachRawPacketListener(
      this.rawEmitter,
      this.timers,
      Events.Raw,
      packet => {
        const parsed = parseEditPacket(packet);
        if (parsed !== null) {
          this.enqueue(parsed.channelId, parsed.id, parsed.content);
        }
      },
      logger
    );
  }

  stop(): void {
    this.rawEmitter.off(Events.Raw, this.onRaw);
    clearOpenBatches(this.batches, this.timers);
    this.retryTokens.clear();
    this.timers.stop();
  }

  private async sendWithRetry(
    payload: ReportEditedMessagesRequest
  ): Promise<GatewayResult<ReportEditedMessagesResponse> | null> {
    if (this.timers.isStopped()) {
      return null;
    }
    try {
      const { result, attempts } = await withGatewayRetry(() => this.reportFn(payload), {
        maxAttempts: REPORT_MAX_ATTEMPTS,
        baseDelayMs: REPORT_RETRY_BASE_DELAY_MS,
        operation: 'reporting edited messages',
        context: {
          channelId: payload.channelId,
          count: payload.edits.length,
        },
      });
      if (!result.ok) {
        logger.warn(
          {
            channelId: payload.channelId,
            count: payload.edits.length,
            kind: result.kind,
            status: result.status,
            attempts,
          },
          'Failed to report edited messages to gateway'
        );
      }
      return result;
    } catch (err) {
      logger.warn(
        { err, channelId: payload.channelId, count: payload.edits.length },
        'Unexpected error reporting edited messages to gateway'
      );
      return null;
    }
  }

  private async retryYoungUnmatched(
    channelId: string,
    youngEdits: readonly { discordMessageId: string; content: string }[]
  ): Promise<void> {
    const token = Symbol('edit-retry');
    for (const item of youngEdits) {
      this.retryTokens.set(item.discordMessageId, token);
    }
    try {
      if (!(await this.timers.sleep(MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_DELAY_MS))) {
        return;
      }
      const currentEdits = youngEdits.filter(
        item => this.retryTokens.get(item.discordMessageId) === token
      );
      if (currentEdits.length === 0) {
        return;
      }
      for (const item of currentEdits) {
        this.retryTokens.delete(item.discordMessageId);
      }
      await this.sendWithRetry({ channelId, edits: currentEdits });
    } finally {
      for (const item of youngEdits) {
        if (this.retryTokens.get(item.discordMessageId) === token) {
          this.retryTokens.delete(item.discordMessageId);
        }
      }
    }
  }

  private async flushBatch(
    channelId: string,
    editsMap: Map<string, PendingEditEntry>
  ): Promise<void> {
    if (this.timers.isStopped() || editsMap.size === 0) {
      return;
    }
    const edits = [...editsMap.entries()].map(([discordMessageId, entry]) => ({
      discordMessageId,
      content: entry.content,
    }));
    const result = await this.sendWithRetry({ channelId, edits });
    if (result === null || !result.ok || this.timers.isStopped()) {
      return;
    }

    const youngUnmatched: { discordMessageId: string; content: string }[] = [];
    for (const id of result.data.unmatched) {
      const entry = editsMap.get(id);
      if (entry === undefined) {
        continue;
      }
      if (
        entry.receivedAt - snowflakeToMs(BigInt(id)) <
        MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_MAX_AGE_MS
      ) {
        youngUnmatched.push({ discordMessageId: id, content: entry.content });
      }
    }
    if (youngUnmatched.length > 0) {
      void this.retryYoungUnmatched(channelId, youngUnmatched).catch((err: unknown) => {
        logger.warn({ err, channelId }, 'Unexpected error retrying unmatched edit ids');
      });
    }
  }

  private flushOpenBatch(channelId: string): void {
    const batch = takeOpenBatch(this.batches, this.timers, channelId);
    if (batch === undefined) {
      return;
    }
    void this.flushBatch(channelId, batch.edits).catch((err: unknown) => {
      logger.warn({ err, channelId }, 'Unexpected error flushing edited message batch');
    });
  }

  private enqueue(channelId: string, id: string, content: string): void {
    // Supersede any sleeping unmatched retry so stale content never overwrites a newer edit.
    this.retryTokens.delete(id);
    const receivedAt = this.now();
    let batch = this.batches.get(channelId);
    if (batch === undefined) {
      const timer = this.timers.schedule(MESSAGE_EDIT_LIMITS.BATCH_FLUSH_MS, () => {
        this.flushOpenBatch(channelId);
      });
      batch = { edits: new Map<string, PendingEditEntry>(), timer };
      this.batches.set(channelId, batch);
    }
    // Last content wins within a batch window.
    batch.edits.set(id, { content, receivedAt });
    if (batch.edits.size >= MESSAGE_EDIT_LIMITS.MAX_BATCH_EDITS) {
      this.flushOpenBatch(channelId);
    }
  }
}

/**
 * Subscribe to raw Discord `MESSAGE_UPDATE` gateway dispatches for user
 * messages, batch per channel (last content wins), and report to api-gateway.
 */
export function registerMessageEditReporter(
  client: Client,
  deps?: MessageEditReporterDeps
): MessageEditReporterHandle {
  const reportFn =
    deps?.reportEditedMessages ??
    ((input: ReportEditedMessagesRequest) => getServiceClient().reportEditedMessages(input));
  const now = deps?.now ?? (() => Date.now());
  const reporter = new MessageEditReporter(client, reportFn, now);
  return { stop: () => reporter.stop() };
}
