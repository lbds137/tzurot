import { vi } from 'vitest';

/**
 * Runs `start` under fake timers and drains all pending timers (e.g. retry
 * backoff) before the returned promise is awaited. Real timers are restored
 * even when `start` throws, unless the caller was already on fake timers: a
 * caller already on fake timers stays on fake timers.
 *
 * The drain uses `vi.runAllTimersAsync()`, so it fires every pending timer, not
 * only backoff waits. `start` must not leave recurring or never-cleared timers:
 * a recurring timer makes `runAllTimersAsync` throw at its loop limit, and an
 * uncleared timeout would fire silently. Callers needing a bounded drain should
 * use `vi.advanceTimersByTimeAsync(ms)` directly. `start` must also reach its
 * timers through promise chains only, not real I/O: otherwise the drain may
 * finish before the first timer is scheduled and the test hangs (not verified
 * by a dedicated test).
 */
export async function runWithFakeTimers<T>(start: () => Promise<T>): Promise<T> {
  const wasFake = vi.isFakeTimers();
  if (!wasFake) {
    vi.useFakeTimers();
  }
  try {
    const promise = start();
    // Handled before draining timers so an expected rejection is not reported as unhandled;
    // removing this line makes vitest fail the run with an unhandled rejection.
    promise.catch(() => undefined);
    await vi.runAllTimersAsync();
    return await promise;
  } finally {
    if (!wasFake) {
      vi.useRealTimers();
    }
  }
}
