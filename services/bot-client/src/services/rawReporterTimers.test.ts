import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  TimerRegistry,
  attachRawPacketListener,
  clearOpenBatches,
  takeOpenBatch,
} from './rawReporterTimers.js';

describe('TimerRegistry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires scheduled callbacks and resolves sleeps when not stopped', async () => {
    const timers = new TimerRegistry();
    const cb = vi.fn();
    timers.schedule(100, cb);
    const sleepPromise = timers.sleep(200);

    await vi.advanceTimersByTimeAsync(200);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(await sleepPromise).toBe(true);
    expect(timers.isStopped()).toBe(false);
  });

  it('clears individual handles and resolves zero-or-negative sleeps immediately', async () => {
    const timers = new TimerRegistry();
    const cb = vi.fn();
    const handle = timers.schedule(100, cb);
    timers.clear(handle);

    expect(await timers.sleep(0)).toBe(true);
    expect(await timers.sleep(-5)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(cb).not.toHaveBeenCalled();
  });

  it('cancels pending sleeps and scheduled callbacks on stop() and refuses new sleeps', async () => {
    const timers = new TimerRegistry();
    const cb = vi.fn();
    timers.schedule(1_000, cb);
    const sleepPromise = timers.sleep(5_000);

    timers.stop();
    expect(timers.isStopped()).toBe(true);
    expect(await sleepPromise).toBe(false);
    expect(await timers.sleep(0)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cb).not.toHaveBeenCalled();
  });

  it('guards raw listeners, takes one open batch, and clears all open batches', () => {
    const timers = new TimerRegistry();
    let registered: ((packet: unknown) => void) | undefined;
    const emitter = {
      on: vi.fn((_event: string, listener: (packet: unknown) => void) => {
        registered = listener;
      }),
      off: vi.fn(),
    };
    const warn = vi.fn();
    const seen: unknown[] = [];

    attachRawPacketListener(
      emitter,
      timers,
      'raw',
      packet => {
        if (packet === 'boom') {
          throw new Error('listener failure');
        }
        seen.push(packet);
      },
      { warn }
    );
    registered?.('ok');
    registered?.('boom');
    expect(seen).toEqual(['ok']);
    expect(warn).toHaveBeenCalledTimes(1);

    const cb = vi.fn();
    const batches = new Map([
      ['ch-1', { timer: timers.schedule(500, cb), value: 1 }],
      ['ch-2', { timer: timers.schedule(500, cb), value: 2 }],
    ]);
    expect(takeOpenBatch(batches, timers, 'missing')).toBeUndefined();
    expect(takeOpenBatch(batches, timers, 'ch-1')?.value).toBe(1);
    expect(batches.has('ch-1')).toBe(false);
    clearOpenBatches(batches, timers);
    expect(batches.size).toBe(0);

    timers.stop();
    registered?.('after-stop');
    expect(seen).toEqual(['ok']);
    vi.advanceTimersByTime(1_000);
    expect(cb).not.toHaveBeenCalled();
  });
});
