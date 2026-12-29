/**
 * Voice Transcript Ordering Service
 *
 * Ensures voice-message transcript replies in a channel (guild or DM) are
 * posted in message send order rather than transcription-finish order, while
 * allowing all transcriptions to run concurrently.
 *
 * Algorithm:
 * 1. Register a slot synchronously when transcription begins (before any await)
 * 2. Hold back only Discord posting until no earlier registered slot is pending
 * 3. Bounded wait (TIMEOUTS.VOICE_TRANSCRIPT_ORDERING_MAX_WAIT) evicts stalled
 *    predecessors so later clips still post; evicted predecessors still post
 *    immediately if they eventually complete
 */

import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { KeyedSerialQueue } from './channelQueueLock.js';

const logger = createLogger('VoiceTranscriptOrdering');

const SNOWFLAKE_RE = /^\d+$/;

/** Registered voice message position in a channel's transcript reply order. */
export interface TranscriptSlot {
  channelId: string;
  slotId: string;
  timestamp: number;
  snowflake: bigint | null;
  seq: number;
}

interface BufferedTranscript {
  slot: TranscriptSlot;
  receivedAt: number;
  postFn: () => Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface ChannelQueue {
  pending: Map<string, TranscriptSlot>;
  buffered: BufferedTranscript[];
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

/** Parse a Discord snowflake string for same-millisecond tie-breaking. */
function parseSnowflake(messageId: string | undefined): bigint | null {
  if (messageId === undefined || !SNOWFLAKE_RE.test(messageId)) {
    return null;
  }
  return BigInt(messageId);
}

/** Strict total order over slots: send timestamp, Discord snowflake, then registration seq. */
function compareSlots(a: TranscriptSlot, b: TranscriptSlot): number {
  if (a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }
  if (a.snowflake !== null && b.snowflake !== null && a.snowflake !== b.snowflake) {
    return a.snowflake < b.snowflake ? -1 : 1;
  }
  return a.seq - b.seq;
}

/**
 * Per-channel ordering buffer for voice-message transcript replies.
 *
 * No periodic cleanup interval is used: every `register()` caller must pair it
 * with `deliver()` and a `finally { release(slot) }` safety net.
 */
export class VoiceTranscriptOrdering {
  private readonly maxWaitMs: number;
  private readonly channelQueues = new Map<string, ChannelQueue>();
  private readonly channelLocks = new KeyedSerialQueue();
  private nextSeq = 0;

  constructor(maxWaitMs: number = TIMEOUTS.VOICE_TRANSCRIPT_ORDERING_MAX_WAIT) {
    this.maxWaitMs = maxWaitMs;
  }

  /**
   * Register a voice message slot BEFORE starting transcription.
   * Synchronous so back-to-back arrivals establish order before any await.
   */
  register(
    channelId: string,
    messageId: string | undefined,
    messageTimestamp?: number
  ): TranscriptSlot {
    const seq = this.nextSeq++;
    const timestamp =
      typeof messageTimestamp === 'number' && Number.isFinite(messageTimestamp)
        ? messageTimestamp
        : Date.now();
    const slot: TranscriptSlot = {
      channelId,
      slotId: `${messageId ?? 'msg'}:${seq}`,
      timestamp,
      snowflake: parseSnowflake(messageId),
      seq,
    };

    let queue = this.channelQueues.get(channelId);
    if (queue === undefined) {
      queue = { pending: new Map(), buffered: [] };
      this.channelQueues.set(channelId, queue);
    }
    queue.pending.set(slot.slotId, slot);

    return slot;
  }

  /**
   * Deliver a transcript reply once no earlier slot in the channel is pending,
   * or once `maxWaitMs` has elapsed while waiting.
   *
   * Contract:
   * - `postFn` must settle (a hanging `postFn` stalls subsequent posts on the channel).
   * - `postFn` must not re-enter `deliver()` or `release()` on the same channel
   *   (would deadlock against per-channel `channelLocks`).
   * - If this slot was already bypassed by timeout, released, or flushed on
   *   shutdown, `postFn` runs immediately so late transcripts are never dropped.
   */
  deliver(slot: TranscriptSlot, postFn: () => Promise<void>): Promise<void> {
    const queue = this.channelQueues.get(slot.channelId);
    if (queue?.pending.has(slot.slotId) !== true) {
      logger.debug(
        { channelId: slot.channelId, slotId: slot.slotId },
        'Voice transcript slot no longer pending - delivering immediately'
      );
      return postFn();
    }

    return new Promise<void>((resolve, reject) => {
      queue.buffered.push({
        slot,
        receivedAt: Date.now(),
        postFn,
        resolve,
        reject,
      });
      void this.processQueue(slot.channelId);
    });
  }

  /**
   * Release a pending slot without waiting (idempotent). Called in `finally`
   * so unexpected errors before `deliver()` never strand later transcripts.
   */
  release(slot: TranscriptSlot): void {
    const queue = this.channelQueues.get(slot.channelId);
    if (queue?.pending.delete(slot.slotId) !== true) {
      return;
    }
    if (queue.buffered.length > 0) {
      void this.processQueue(slot.channelId);
    } else {
      this.cleanupIfEmpty(slot.channelId, queue);
    }
  }

  /**
   * Flush all buffered transcript replies in send order during shutdown.
   * Awaits any in-flight drain first and empties buffers before invoking
   * `postFn` so no entry is delivered twice.
   */
  async shutdown(): Promise<void> {
    for (const queue of this.channelQueues.values()) {
      this.clearChannelTimer(queue);
    }

    await this.channelLocks.drainAll();

    const toDeliver: BufferedTranscript[] = [];
    for (const queue of this.channelQueues.values()) {
      this.clearChannelTimer(queue);
      queue.buffered.sort((a, b) => compareSlots(a.slot, b.slot));
      toDeliver.push(...queue.buffered.splice(0));
      queue.pending.clear();
    }
    this.channelQueues.clear();

    for (const entry of toDeliver) {
      await this.runEntry(entry);
    }
  }

  /** Snapshot queue sizes for diagnostics and tests. */
  getStats(): { channelCount: number; totalPending: number; totalBuffered: number } {
    let totalPending = 0;
    let totalBuffered = 0;

    for (const queue of this.channelQueues.values()) {
      totalPending += queue.pending.size;
      totalBuffered += queue.buffered.length;
    }

    return {
      channelCount: this.channelQueues.size,
      totalPending,
      totalBuffered,
    };
  }

  private hasEarlierPending(queue: ChannelQueue, slot: TranscriptSlot): boolean {
    for (const pending of queue.pending.values()) {
      if (pending.slotId !== slot.slotId && compareSlots(pending, slot) < 0) {
        return true;
      }
    }
    return false;
  }

  private evictEarlierPending(queue: ChannelQueue, slot: TranscriptSlot): number {
    let evicted = 0;
    for (const [pendingId, pending] of queue.pending) {
      if (pendingId !== slot.slotId && compareSlots(pending, slot) < 0) {
        queue.pending.delete(pendingId);
        evicted++;
      }
    }
    return evicted;
  }

  private clearChannelTimer(queue: ChannelQueue): void {
    if (queue.timeoutTimer !== undefined) {
      clearTimeout(queue.timeoutTimer);
      queue.timeoutTimer = undefined;
    }
  }

  private armChannelTimer(channelId: string, queue: ChannelQueue, waitTimeMs: number): void {
    this.clearChannelTimer(queue);
    const delayMs = Math.max(1, this.maxWaitMs - waitTimeMs);
    queue.timeoutTimer = setTimeout(() => {
      queue.timeoutTimer = undefined;
      void this.processQueue(channelId).catch((err: unknown) => {
        logger.error({ err, channelId }, 'Error in voice transcript ordering timeout callback');
      });
    }, delayMs);
    queue.timeoutTimer.unref();
  }

  private processQueue(channelId: string): Promise<void> {
    return this.channelLocks.run(channelId, () => this.drainChannelQueue(channelId));
  }

  private async drainChannelQueue(channelId: string): Promise<void> {
    const queue = this.channelQueues.get(channelId);
    if (queue === undefined) {
      return;
    }

    this.clearChannelTimer(queue);

    while (queue.buffered.length > 0) {
      queue.buffered.sort((a, b) => compareSlots(a.slot, b.slot));
      const head = queue.buffered[0];
      const blocked = this.hasEarlierPending(queue, head.slot);
      const waitTimeMs = Date.now() - head.receivedAt;
      const isTimedOut = waitTimeMs >= this.maxWaitMs;

      if (blocked && !isTimedOut) {
        this.armChannelTimer(channelId, queue, waitTimeMs);
        break;
      }

      if (blocked && isTimedOut) {
        const bypassedCount = this.evictEarlierPending(queue, head.slot);
        logger.warn(
          {
            channelId,
            slotId: head.slot.slotId,
            waitTimeMs,
            maxWaitMs: this.maxWaitMs,
            bypassedCount,
          },
          'Delivering voice transcript after timeout (earlier slot bypassed)'
        );
      }

      queue.buffered.shift();
      queue.pending.delete(head.slot.slotId);
      let outcome: { ok: true } | { ok: false; err: unknown };
      try {
        await head.postFn();
        outcome = { ok: true };
      } catch (err) {
        outcome = { ok: false, err };
      }
      // Clean up before resolving/rejecting so callers resuming from deliver()
      // observe an empty queue once the final entry settles.
      this.cleanupIfEmpty(channelId, queue);
      if (outcome.ok) {
        head.resolve();
      } else {
        head.reject(outcome.err);
      }
    }

    this.cleanupIfEmpty(channelId, queue);
  }

  private async runEntry(entry: BufferedTranscript): Promise<void> {
    try {
      await entry.postFn();
      entry.resolve();
    } catch (err) {
      entry.reject(err);
    }
  }

  private cleanupIfEmpty(channelId: string, queue: ChannelQueue): void {
    if (queue.pending.size === 0 && queue.buffered.length === 0) {
      this.clearChannelTimer(queue);
      this.channelQueues.delete(channelId);
    }
  }
}
