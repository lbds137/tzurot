import { vi } from 'vitest';

/**
 * Runs `start` under fake timers and drains the retry backoff timers before the
 * returned promise is awaited. Real timers are restored even when `start` throws.
 *
 * The drain uses `vi.runAllTimersAsync()`, so it fires every pending timer, not
 * only backoff waits. `start` must not leave recurring or never-cleared timers:
 * a recurring timer makes `runAllTimersAsync` throw at its loop limit, and an
 * uncleared timeout would fire silently. Callers needing a bounded drain should
 * use `vi.advanceTimersByTimeAsync(ms)` directly.
 */
export async function runWithFakeTimers<T>(start: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const promise = start();
    // Handled before draining timers so an expected rejection is not reported as unhandled.
    promise.catch(() => undefined);
    await vi.runAllTimersAsync();
    return await promise;
  } finally {
    vi.useRealTimers();
  }
}
