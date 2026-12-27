/**
 * Bounded cross-channel delivery dispatcher for ResultsListener.
 *
 * Runs result deliveries concurrently across distinct channels up to a global
 * concurrency cap while serializing deliveries within the same channel,
 * deduplicating in-flight stream message IDs across pending re-reads, and
 * supporting bounded shutdown drain.
 */

import { type Redis as IORedis } from 'ioredis';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { sleepUnref } from './resultsListenerLease.js';
import { parseFieldPairs } from './resultsStreamParsing.js';

export const DEFAULT_MAX_CONCURRENCY = 10;
export const DEFAULT_CHANNEL_KEY = '__default__';

export type ParsedDeliveryEntry =
  | { kind: 'trimmed' }
  | { kind: 'missing-job-id'; jobId: string | undefined }
  | { kind: 'invalid-result'; jobId: string; error: unknown }
  | { kind: 'valid'; jobId: string; result: LLMGenerationResult };

export function parseDeliveryEntry(fields: unknown): ParsedDeliveryEntry {
  if (!Array.isArray(fields)) {
    return { kind: 'trimmed' };
  }

  const messageObj = parseFieldPairs(fields);
  const rawJobId = messageObj.jobId;
  if (typeof rawJobId !== 'string' || rawJobId.trim().length === 0) {
    return { kind: 'missing-job-id', jobId: rawJobId };
  }

  try {
    if (typeof messageObj.result !== 'string') {
      throw new Error('Missing result field in Redis Stream entry');
    }
    const result = JSON.parse(messageObj.result) as LLMGenerationResult;
    return { kind: 'valid', jobId: rawJobId, result };
  } catch (error) {
    return { kind: 'invalid-result', jobId: rawJobId, error };
  }
}

export async function resolveStreamDeliveryAttempts(params: {
  redis: Pick<IORedis, 'xpending'>;
  streamName: string;
  consumerGroup: string;
  messageId: string;
  failedAttempts: Map<string, number>;
  warn: (obj: { err: unknown; messageId: string }, msg: string) => void;
}): Promise<number> {
  const { redis, streamName, consumerGroup, messageId, failedAttempts, warn } = params;
  const localAttempts = (failedAttempts.get(messageId) ?? 0) + 1;
  let attempts = localAttempts;

  try {
    const pendingReply: unknown = await redis.xpending(
      streamName,
      consumerGroup,
      messageId,
      messageId,
      1
    );
    if (Array.isArray(pendingReply) && Array.isArray(pendingReply[0])) {
      const entry = pendingReply[0] as unknown[];
      const deliveryCount = entry[3];
      if (typeof deliveryCount === 'number') {
        attempts = Math.max(deliveryCount, localAttempts);
      }
    }
  } catch (error) {
    warn(
      { err: error, messageId },
      'Failed to query XPENDING delivery count; falling back to in-memory counter'
    );
  }

  failedAttempts.set(messageId, attempts);
  return attempts;
}

export interface ResultsDeliveryItem {
  messageId: string;
  jobId?: string;
  channelKey: string;
  run: () => Promise<void>;
}

export interface ResultsDeliveryDispatcherOptions {
  maxConcurrency?: number;
  maxQueued?: number;
  canDispatch: () => boolean;
}

export class ResultsDeliveryDispatcher {
  private readonly maxConcurrency: number;
  private readonly maxQueued: number;
  private readonly canDispatch: () => boolean;

  private activeCount = 0;
  private queuedCount = 0;
  private readonly inFlightMessageIds = new Set<string>();
  private readonly inFlightJobIds = new Map<string, number>();
  private readonly activeChannels = new Set<string>();
  private readonly channelQueues = new Map<string, ResultsDeliveryItem[]>();
  private readonly capacityWaiters = new Set<() => void>();
  private readonly drainWaiters = new Set<() => void>();

  constructor(opts: ResultsDeliveryDispatcherOptions) {
    this.maxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
    this.maxQueued = Math.max(
      this.maxConcurrency,
      Math.floor(opts.maxQueued ?? Math.max(this.maxConcurrency * 10, 100))
    );
    this.canDispatch = opts.canDispatch;
  }

  isInFlight(messageId: string): boolean {
    return this.inFlightMessageIds.has(messageId);
  }

  hasJob(jobId: string): boolean {
    return (this.inFlightJobIds.get(jobId) ?? 0) > 0;
  }

  get activeDeliveryCount(): number {
    return this.activeCount;
  }

  get hasCapacity(): boolean {
    return this.activeCount < this.maxConcurrency && this.queuedCount < this.maxQueued;
  }

  waitForCapacity(): Promise<void> {
    if (this.hasCapacity || !this.canDispatch()) {
      return Promise.resolve();
    }

    return new Promise<void>(resolve => {
      this.capacityWaiters.add(resolve);
    });
  }

  enqueue(item: ResultsDeliveryItem): boolean {
    if (!this.canDispatch() || this.inFlightMessageIds.has(item.messageId)) {
      return false;
    }

    this.inFlightMessageIds.add(item.messageId);
    if (item.jobId !== undefined) {
      this.inFlightJobIds.set(item.jobId, (this.inFlightJobIds.get(item.jobId) ?? 0) + 1);
    }
    let queue = this.channelQueues.get(item.channelKey);
    if (queue === undefined) {
      queue = [];
      this.channelQueues.set(item.channelKey, queue);
    }
    queue.push(item);
    this.queuedCount += 1;
    this.pump();
    return true;
  }

  dropQueuedItems(): void {
    for (const queue of this.channelQueues.values()) {
      for (const item of queue) {
        this.inFlightMessageIds.delete(item.messageId);
        this.decrementJobId(item.jobId);
      }
    }
    this.channelQueues.clear();
    this.queuedCount = 0;
    this.notifyWaiters();
  }

  private decrementJobId(jobId: string | undefined): void {
    if (jobId === undefined) {
      return;
    }
    const next = (this.inFlightJobIds.get(jobId) ?? 1) - 1;
    if (next <= 0) {
      this.inFlightJobIds.delete(jobId);
    } else {
      this.inFlightJobIds.set(jobId, next);
    }
  }

  wakeWaiters(): void {
    if (!this.canDispatch()) {
      this.dropQueuedItems();
    }
    this.resolveCapacityWaiters();
    if (this.activeCount === 0) {
      this.resolveDrainWaiters();
    }
  }

  async drain(timeoutMs: number): Promise<boolean> {
    this.dropQueuedItems();
    this.resolveCapacityWaiters();
    if (this.activeCount === 0) {
      return true;
    }

    let resolveDrain!: () => void;
    const drainPromise = new Promise<boolean>(resolve => {
      resolveDrain = () => resolve(true);
      this.drainWaiters.add(resolveDrain);
    });

    const drained = await Promise.race([drainPromise, sleepUnref(timeoutMs).then(() => false)]);
    if (!drained) {
      this.drainWaiters.delete(resolveDrain);
    }
    return drained;
  }

  private pump(): void {
    while (this.canDispatch() && this.activeCount < this.maxConcurrency) {
      const next = this.dequeueNextRunnable();
      if (next === undefined) {
        break;
      }
      this.activeChannels.add(next.channelKey);
      this.activeCount += 1;
      void this.executeItem(next);
    }
  }

  private dequeueNextRunnable(): ResultsDeliveryItem | undefined {
    for (const [channelKey, queue] of this.channelQueues) {
      if (this.activeChannels.has(channelKey) || queue.length === 0) {
        continue;
      }
      const item = queue.shift();
      if (item === undefined) {
        continue;
      }
      this.queuedCount -= 1;
      if (queue.length === 0) {
        this.channelQueues.delete(channelKey);
      }
      return item;
    }
    return undefined;
  }

  private async executeItem(item: ResultsDeliveryItem): Promise<void> {
    try {
      await item.run();
    } finally {
      this.inFlightMessageIds.delete(item.messageId);
      this.decrementJobId(item.jobId);
      this.activeChannels.delete(item.channelKey);
      this.activeCount -= 1;
      if (this.canDispatch()) {
        this.pump();
      } else {
        this.dropQueuedItems();
      }
      this.notifyWaiters();
    }
  }

  private notifyWaiters(): void {
    if (this.hasCapacity || !this.canDispatch()) {
      this.resolveCapacityWaiters();
    }
    if (this.activeCount === 0) {
      this.resolveDrainWaiters();
    }
  }

  private resolveCapacityWaiters(): void {
    if (this.capacityWaiters.size === 0) {
      return;
    }
    const waiters = Array.from(this.capacityWaiters);
    this.capacityWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private resolveDrainWaiters(): void {
    if (this.drainWaiters.size === 0) {
      return;
    }
    const waiters = Array.from(this.drainWaiters);
    this.drainWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }
}
