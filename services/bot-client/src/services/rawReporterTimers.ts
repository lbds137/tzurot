/**
 * Shared raw-gateway emitter shape and cancellable timeout registry for
 * bot-client's live Discord gateway reporters (`MessageDeleteReporter` and
 * `MessageEditReporter`).
 */

/**
 * Narrow raw-gateway emitter shape (matching `GatewayWatchdog.ts`), because
 * discord.js omits `raw` from `ClientEvents`.
 */
export interface RawGatewayEmitter {
  on(event: string, listener: (packet: unknown) => void): unknown;
  off(event: string, listener: (packet: unknown) => void): unknown;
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

export interface TimedBatch {
  timer: NodeJS.Timeout;
}

/**
 * Subscribe to raw gateway packets with stopped-state and error guards so
 * unexpected listener errors cannot escape into discord.js's emitter.
 */
export function attachRawPacketListener(
  rawEmitter: RawGatewayEmitter,
  timers: TimerRegistry,
  rawEvent: string,
  onPacket: (packet: unknown) => void,
  logger: { warn(obj: unknown, msg: string): void }
): (packet: unknown) => void {
  const listener = (packet: unknown): void => {
    try {
      if (timers.isStopped()) {
        return;
      }
      onPacket(packet);
    } catch (err) {
      logger.warn({ err }, 'Unexpected error handling raw gateway packet');
    }
  };
  rawEmitter.on(rawEvent, listener);
  return listener;
}

/**
 * Remove and cancel the open batch timer for one channel, returning the batch
 * for flushing if it was still open.
 */
export function takeOpenBatch<T extends TimedBatch>(
  batches: Map<string, T>,
  timers: TimerRegistry,
  channelId: string
): T | undefined {
  const batch = batches.get(channelId);
  if (batch === undefined) {
    return undefined;
  }
  timers.clear(batch.timer);
  batches.delete(channelId);
  return batch;
}

/** Cancel and discard every pending channel batch. */
export function clearOpenBatches<T extends TimedBatch>(
  batches: Map<string, T>,
  timers: TimerRegistry
): void {
  for (const batch of batches.values()) {
    timers.clear(batch.timer);
  }
  batches.clear();
}
