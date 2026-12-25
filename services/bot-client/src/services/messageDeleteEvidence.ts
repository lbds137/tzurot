/**
 * Absence-evidence fetching and cancellable timer helpers for
 * `MessageDeleteReporter`.
 *
 * Extracted to keep `MessageDeleteReporter.ts` focused on gateway packet
 * parsing, per-channel batching, and retry orchestration within ESLint's line
 * and function-size limits.
 */

import type { Client, Collection, Message } from 'discord.js';
import type { GatewayResult } from '@tzurot/clients';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import type {
  ReportDeletedMessagesRequest,
  ReportDeletedMessagesResponse,
} from '@tzurot/common-types/schemas/api/internal';
import type { createLogger } from '@tzurot/common-types/utils/logger';
import { msToSnowflake, snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import { foreignWebhookMarker } from './channelFetcher/SyncExecutor.js';

type Logger = ReturnType<typeof createLogger>;

export const MESSAGE_DELETE_LIMITS = {
  /** Delay after the first id arrives in an open channel batch before flushing (ms). */
  BATCH_FLUSH_MS: 1_000,
  /** Maximum unique message ids per gateway delete-report request (matches schema max). */
  MAX_BATCH_IDS: 100,
  /** Maximum message age at receipt for scheduling a single unmatched retry (ms). */
  UNMATCHED_RETRY_MAX_AGE_MS: 60_000,
  /** Wait before retrying young unmatched ids once without evidence (ms). */
  UNMATCHED_RETRY_DELAY_MS: 10_000,
  /** Extra buffer past `PROXY_REPOST.REPOST_WINDOW_MS` before fetching absence evidence (ms). */
  EVIDENCE_WAIT_BUFFER_MS: 2_000,
  /** Discord REST page limit when fetching absence evidence. */
  EVIDENCE_PAGE_LIMIT: 100,
} as const;

export interface EvidenceMessage {
  discordMessageId: string;
  foreignWebhook?: { applicationId?: string };
}

export interface FetchedEvidencePage {
  observedBefore: string;
  observedBeforeBigInt: bigint;
  complete: boolean;
  oldestId: bigint | null;
  messages: EvidenceMessage[];
}

/**
 * Tracks active timeouts for a reporter instance so `stop()` cancels every
 * pending batch flush, unmatched retry, and evidence wait cleanly.
 */
export class TimerRegistry {
  private stopped = false;
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly sleepCancels = new Set<() => void>();

  isStopped(): boolean {
    return this.stopped;
  }

  schedule(ms: number, fn: () => void): NodeJS.Timeout {
    const handle = setTimeout(() => {
      this.timers.delete(handle);
      if (!this.stopped) {
        fn();
      }
    }, ms);
    this.timers.add(handle);
    return handle;
  }

  clear(handle: NodeJS.Timeout): void {
    clearTimeout(handle);
    this.timers.delete(handle);
  }

  /**
   * Resolves `true` once `ms` elapses, or `false` immediately if `stop()` is
   * called first.
   */
  sleep(ms: number): Promise<boolean> {
    if (this.stopped) {
      return Promise.resolve(false);
    }
    if (ms <= 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      const cancel = (): void => {
        clearTimeout(handle);
        this.timers.delete(handle);
        this.sleepCancels.delete(cancel);
        resolve(false);
      };
      const handle = setTimeout(() => {
        this.timers.delete(handle);
        this.sleepCancels.delete(cancel);
        resolve(!this.stopped);
      }, ms);
      this.timers.add(handle);
      this.sleepCancels.add(cancel);
    });
  }

  stop(): void {
    this.stopped = true;
    for (const cancel of [...this.sleepCancels]) {
      cancel();
    }
    for (const handle of [...this.timers]) {
      clearTimeout(handle);
    }
    this.timers.clear();
  }
}

/**
 * Wait needed before fetching absence evidence for a message posted at `id`'s
 * snowflake timestamp and deleted at `receivedAt` (the packet arrival time).
 */
export function computeEvidenceWaitMs(id: string, receivedAt: number): number {
  const postMs = snowflakeToMs(BigInt(id));
  return Math.max(
    0,
    postMs +
      PROXY_REPOST.REPOST_WINDOW_MS +
      MESSAGE_DELETE_LIMITS.EVIDENCE_WAIT_BUFFER_MS -
      receivedAt
  );
}

/**
 * Whether an already-fetched evidence page covers both `id` itself and its full
 * PluralKit repost window.
 */
export function pageCoversId(page: FetchedEvidencePage, id: string): boolean {
  const idBigInt = BigInt(id);
  const postMs = snowflakeToMs(idBigInt);
  const requiredUpper = msToSnowflake(postMs + PROXY_REPOST.REPOST_WINDOW_MS + 1);
  const withinLower = page.complete || (page.oldestId !== null && idBigInt >= page.oldestId);
  return (
    idBigInt < page.observedBeforeBigInt &&
    withinLower &&
    requiredUpper <= page.observedBeforeBigInt
  );
}

interface MessageFetchableChannel {
  messages: {
    fetch(options: {
      before: string;
      limit: number;
      cache: boolean;
    }): Promise<Collection<string, Message>>;
  };
}

function isMessageFetchableChannel(channel: unknown): channel is MessageFetchableChannel {
  if (typeof channel !== 'object' || channel === null || !('messages' in channel)) {
    return false;
  }
  const messages = channel.messages;
  return (
    typeof messages === 'object' &&
    messages !== null &&
    typeof (messages as { fetch?: unknown }).fetch === 'function'
  );
}

async function resolveFetchableChannel(
  client: Client,
  channelId: string
): Promise<MessageFetchableChannel | null> {
  const cached = client.channels.cache.get(channelId);
  if (cached !== undefined) {
    return isMessageFetchableChannel(cached) ? cached : null;
  }
  const fetched = await client.channels.fetch(channelId);
  return isMessageFetchableChannel(fetched) ? fetched : null;
}

function buildEvidencePage(
  observedBefore: string,
  fetched: Collection<string, Message>
): FetchedEvidencePage {
  const messages: EvidenceMessage[] = [];
  let oldestId: bigint | null = null;
  for (const message of fetched.values()) {
    const fw = foreignWebhookMarker(message);
    messages.push({
      discordMessageId: message.id,
      ...(fw !== undefined && { foreignWebhook: fw }),
    });
    const idBigInt = BigInt(message.id);
    if (oldestId === null || idBigInt < oldestId) {
      oldestId = idBigInt;
    }
  }
  return {
    observedBefore,
    observedBeforeBigInt: BigInt(observedBefore),
    complete: fetched.size < MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT,
    oldestId,
    messages,
  };
}

export interface FetchEvidenceParams {
  channelId: string;
  ids: readonly string[];
  receivedAtById: ReadonlyMap<string, number>;
  client: Client;
  sendReport: (
    payload: ReportDeletedMessagesRequest
  ) => Promise<GatewayResult<ReportDeletedMessagesResponse> | null>;
  timers: TimerRegistry;
  logger: Logger;
  now: () => number;
}

async function resolveChannelOrLog(
  client: Client,
  channelId: string,
  remainingCount: number,
  logger: Logger
): Promise<MessageFetchableChannel | null> {
  try {
    const channel = await resolveFetchableChannel(client, channelId);
    if (channel === null) {
      logger.info(
        { channelId, count: remainingCount },
        'Skipping live-delete absence evidence: channel is not text-based'
      );
    }
    return channel;
  } catch {
    logger.info(
      { channelId, count: remainingCount },
      'Skipping live-delete absence evidence: failed to fetch channel'
    );
    return null;
  }
}

async function fetchPageOrLog(
  channel: MessageFetchableChannel,
  channelId: string,
  observedBefore: string,
  remainingCount: number,
  logger: Logger
): Promise<FetchedEvidencePage | null> {
  try {
    const fetched = await channel.messages.fetch({
      before: observedBefore,
      limit: MESSAGE_DELETE_LIMITS.EVIDENCE_PAGE_LIMIT,
      cache: false,
    });
    return buildEvidencePage(observedBefore, fetched);
  } catch {
    logger.info(
      { channelId, count: remainingCount },
      'Skipping live-delete absence evidence: failed to fetch channel messages'
    );
    return null;
  }
}

/**
 * Fetch Discord absence-evidence pages for user message ids the gateway flagged
 * as `needsEvidence`, newest first, reusing an earlier page for any older id it
 * already covers. On channel/message fetch failure, logs ONE info line and
 * sends NO evidence request (never sends an empty page on failure).
 */
export async function fetchEvidenceAndReport(params: FetchEvidenceParams): Promise<void> {
  const { channelId, ids, receivedAtById, client, sendReport, timers, logger, now } = params;
  const sorted = [...ids].sort((a, b) => {
    const aVal = BigInt(a);
    const bVal = BigInt(b);
    return bVal > aVal ? 1 : bVal < aVal ? -1 : 0;
  });

  const handled = new Set<string>();
  let channel: MessageFetchableChannel | null = null;

  for (const id of sorted) {
    if (handled.has(id) || timers.isStopped()) {
      continue;
    }
    const waitMs = computeEvidenceWaitMs(id, receivedAtById.get(id) ?? now());
    if (waitMs > 0 && !(await timers.sleep(waitMs))) {
      return;
    }

    const remainingCount = sorted.length - handled.size;
    channel ??= await resolveChannelOrLog(client, channelId, remainingCount, logger);
    if (channel === null || timers.isStopped()) {
      return;
    }

    const observedBefore = String(
      msToSnowflake(snowflakeToMs(BigInt(id)) + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );
    const page = await fetchPageOrLog(channel, channelId, observedBefore, remainingCount, logger);
    if (page === null || timers.isStopped()) {
      return;
    }

    const coveredIds = sorted.filter(
      candidate => !handled.has(candidate) && (candidate === id || pageCoversId(page, candidate))
    );
    for (const covered of coveredIds) {
      handled.add(covered);
    }

    await sendReport({
      channelId,
      deletedMessageIds: coveredIds,
      evidence: {
        observedBefore: page.observedBefore,
        complete: page.complete,
        messages: page.messages,
      },
    });
  }
}
