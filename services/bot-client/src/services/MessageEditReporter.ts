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
  /** Maximum wait before retrying young unmatched edits once (ms). */
  UNMATCHED_RETRY_DELAY_MS: 10_000,
  /** Maximum per-id generation counters retained for stale-edit supersession. */
  MAX_TRACKED_GENERATIONS: 10_000,
} as const;

const MessageEditIdsSchema = z.object({
  channel_id: DiscordSnowflakeSchema,
  id: DiscordSnowflakeSchema,
});

interface PendingEditEntry {
  content: string;
  receivedAt: number;
  gen: number;
}

interface TrackedEdit {
  discordMessageId: string;
  content: string;
  gen: number;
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
  private readonly generations = new Map<string, number>();
  private readonly channelChains = new Map<string, Promise<void>>();
  private genSeq = 0;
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
    this.generations.clear();
    this.channelChains.clear();
    this.timers.stop();
  }

  private bumpGeneration(id: string): number {
    const gen = ++this.genSeq;
    // Delete-then-set refreshes insertion order so eviction drops the least-recently-edited id.
    this.generations.delete(id);
    this.generations.set(id, gen);
    if (this.generations.size > MESSAGE_EDIT_LIMITS.MAX_TRACKED_GENERATIONS) {
      const oldestKey = this.generations.keys().next().value;
      if (oldestKey !== undefined) {
        this.generations.delete(oldestKey);
      }
    }
    return gen;
  }

  private isCurrent(id: string, gen: number): boolean {
    return this.generations.get(id) === gen;
  }

  private filterCurrent(edits: readonly TrackedEdit[]): TrackedEdit[] {
    return edits.filter(edit => this.isCurrent(edit.discordMessageId, edit.gen));
  }

  private enqueueChannelWork(channelId: string, work: () => Promise<void>): void {
    if (this.timers.isStopped()) {
      return;
    }
    const previous = this.channelChains.get(channelId) ?? Promise.resolve();
    const run = previous
      .then(async () => {
        if (!this.timers.isStopped()) {
          await work();
        }
      })
      .catch((err: unknown) => {
        logger.warn({ err, channelId }, 'Unexpected error processing edited message batch');
      })
      .finally(() => {
        if (this.channelChains.get(channelId) === run) {
          this.channelChains.delete(channelId);
        }
      });
    this.channelChains.set(channelId, run);
  }

  private async sendWithRetry(
    channelId: string,
    edits: readonly TrackedEdit[]
  ): Promise<GatewayResult<ReportEditedMessagesResponse> | null> {
    const initialFresh = this.filterCurrent(edits);
    if (this.timers.isStopped() || initialFresh.length === 0) {
      return null;
    }
    try {
      const { result, attempts } = await withGatewayRetry(
        async () => {
          const fresh = this.filterCurrent(edits);
          if (this.timers.isStopped() || fresh.length === 0) {
            return {
              ok: true as const,
              status: 200,
              data: { updated: 0, unmatched: [] },
            };
          }
          return this.reportFn({
            channelId,
            edits: fresh.map(({ discordMessageId, content }) => ({ discordMessageId, content })),
          });
        },
        {
          maxAttempts: REPORT_MAX_ATTEMPTS,
          baseDelayMs: REPORT_RETRY_BASE_DELAY_MS,
          operation: 'reporting edited messages',
          context: {
            channelId,
            count: initialFresh.length,
          },
        }
      );
      if (!result.ok) {
        logger.warn(
          {
            channelId,
            count: initialFresh.length,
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
        { err, channelId, count: initialFresh.length },
        'Unexpected error reporting edited messages to gateway'
      );
      return null;
    }
  }

  private async retryYoungUnmatched(
    channelId: string,
    youngEdits: readonly TrackedEdit[]
  ): Promise<void> {
    // Sleep outside `channelChains` so a delayed retry never blocks newer edits in the channel.
    if (!(await this.timers.sleep(MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_DELAY_MS))) {
      return;
    }
    const currentEdits = this.filterCurrent(youngEdits);
    if (currentEdits.length === 0) {
      return;
    }
    this.enqueueChannelWork(channelId, async () => {
      await this.sendWithRetry(channelId, currentEdits);
    });
  }

  private async flushBatch(
    channelId: string,
    editsMap: Map<string, PendingEditEntry>
  ): Promise<void> {
    if (this.timers.isStopped() || editsMap.size === 0) {
      return;
    }
    const trackedEdits: TrackedEdit[] = [...editsMap.entries()].map(
      ([discordMessageId, entry]) => ({
        discordMessageId,
        content: entry.content,
        gen: entry.gen,
      })
    );
    const result = await this.sendWithRetry(channelId, trackedEdits);
    if (result === null || !result.ok || this.timers.isStopped()) {
      return;
    }

    const youngUnmatched: TrackedEdit[] = [];
    for (const id of result.data.unmatched) {
      const entry = editsMap.get(id);
      if (entry === undefined || !this.isCurrent(id, entry.gen)) {
        continue;
      }
      if (
        entry.receivedAt - snowflakeToMs(BigInt(id)) <
        MESSAGE_EDIT_LIMITS.UNMATCHED_RETRY_MAX_AGE_MS
      ) {
        youngUnmatched.push({ discordMessageId: id, content: entry.content, gen: entry.gen });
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
    this.enqueueChannelWork(channelId, () => this.flushBatch(channelId, batch.edits));
  }

  private enqueue(channelId: string, id: string, content: string): void {
    // Bump per-id generation so in-flight batches, retries, and delayed unmatched retries skip stale content.
    const gen = this.bumpGeneration(id);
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
    batch.edits.set(id, { content, receivedAt, gen });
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
