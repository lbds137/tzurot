/**
 * Parallel Retry Tests
 *
 * Tests for batch processing with per-item retry logic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from 'pino';
import { withParallelRetry } from './parallelRetry.js';

describe('withParallelRetry', () => {
  let mockLogger: Logger;

  beforeEach(() => {
    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logger;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should process all items successfully on first attempt', async () => {
    const items = [1, 2, 3];
    const fn = vi.fn((item: number) => Promise.resolve(item * 2));

    const promise = withParallelRetry(items, fn, {
      maxAttempts: 3,
      logger: mockLogger,
    });

    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ index: 0, status: 'success', value: 2, attempts: 1 });
    expect(results[1]).toEqual({ index: 1, status: 'success', value: 4, attempts: 1 });
    expect(results[2]).toEqual({ index: 2, status: 'success', value: 6, attempts: 1 });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('should retry failed items', async () => {
    const items = ['a', 'b', 'c'];
    let attemptCount = 0;

    const fn = vi.fn((item: string) => {
      attemptCount++;
      // Fail first 2 attempts for item 'b'
      if (item === 'b' && attemptCount <= 4) {
        // attempts 2 and 4 (b's 1st and 2nd)
        return Promise.reject(new Error('Fail b'));
      }
      return Promise.resolve(item.toUpperCase());
    });

    const promise = withParallelRetry(items, fn, {
      maxAttempts: 3,
      logger: mockLogger,
      operationName: 'uppercase',
    });

    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ index: 0, status: 'success', value: 'A', attempts: 1 });
    expect(results[1].status).toBe('success');
    expect(results[1].value).toBe('B');
    expect(results[1].attempts).toBeGreaterThan(1);
    expect(results[2]).toEqual({ index: 2, status: 'success', value: 'C', attempts: 1 });
  });

  it('should mark items as failed after max attempts', async () => {
    const items = [1, 2, 3];
    const error = new Error('Persistent failure');

    const fn = vi.fn((item: number) => {
      if (item === 2) {
        return Promise.reject(error);
      }
      return Promise.resolve(item * 2);
    });

    const promise = withParallelRetry(items, fn, {
      maxAttempts: 3,
      logger: mockLogger,
    });

    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ index: 0, status: 'success', value: 2, attempts: 1 });
    expect(results[1]).toEqual({
      index: 1,
      status: 'failed',
      error,
      attempts: 3,
    });
    expect(results[2]).toEqual({ index: 2, status: 'success', value: 6, attempts: 1 });
  });

  it('should stop retrying once all items succeed', async () => {
    const items = [1, 2, 3];
    let callCount = 0;

    const fn = vi.fn((item: number) => {
      callCount++;
      // Fail first attempt for item 2
      if (item === 2 && callCount === 2) {
        return Promise.reject(new Error('Fail once'));
      }
      return Promise.resolve(item * 2);
    });

    const promise = withParallelRetry(items, fn, {
      maxAttempts: 5, // Allow many attempts
      logger: mockLogger,
    });

    await vi.runAllTimersAsync();
    const results = await promise;

    // Should only retry item 2 once, not continue to attempt 5
    expect(results.every(r => r.status === 'success')).toBe(true);
    expect(fn).toHaveBeenCalledTimes(4); // 3 initial + 1 retry for item 2
  });

  it('should provide index to processing function', async () => {
    const items = ['a', 'b', 'c'];
    const fn = vi.fn((item: string, index: number) => {
      return Promise.resolve(`${item}-${index}`);
    });

    const promise = withParallelRetry(items, fn);
    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results[0].value).toBe('a-0');
    expect(results[1].value).toBe('b-1');
    expect(results[2].value).toBe('c-2');
    expect(fn).toHaveBeenCalledWith('a', 0);
    expect(fn).toHaveBeenCalledWith('b', 1);
    expect(fn).toHaveBeenCalledWith('c', 2);
  });

  it('should log progress', async () => {
    const items = [1, 2, 3];
    const fn = vi.fn((item: number) => Promise.resolve(item * 2));

    const promise = withParallelRetry(items, fn, {
      maxAttempts: 2,
      logger: mockLogger,
      operationName: 'multiply',
    });

    await vi.runAllTimersAsync();
    await promise;

    expect(mockLogger.info).toHaveBeenCalled();
    // Check that it logged attempt info
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, total: 3 }),
      expect.stringContaining('multiply')
    );
  });

  it('should handle empty array', async () => {
    const items: number[] = [];
    const fn = vi.fn((item: number) => Promise.resolve(item));

    const promise = withParallelRetry(items, fn);
    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it('should use default options', async () => {
    const items = [1, 2];
    const fn = vi.fn((item: number) => Promise.resolve(item));

    const promise = withParallelRetry(items, fn);
    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results).toHaveLength(2);
    expect(results.every(r => r.status === 'success')).toBe(true);
  });

  it('should respect shouldRetry and skip retries for non-retryable errors', async () => {
    const items = [1, 2, 3];
    const retryableError = new Error('Retryable: timeout');
    const permanentError = new Error('Permanent: 401 unauthorized');

    const fn = vi.fn((item: number) => {
      if (item === 2) return Promise.reject(permanentError);
      if (item === 3) return Promise.reject(retryableError);
      return Promise.resolve(item * 2);
    });

    // Only retry retryable errors, not permanent ones
    const shouldRetry = vi.fn((error: unknown) => {
      return error === retryableError;
    });

    const promise = withParallelRetry(items, fn, {
      maxAttempts: 3,
      logger: mockLogger,
      shouldRetry,
    });

    await vi.runAllTimersAsync();
    const results = await promise;

    expect(results).toHaveLength(3);
    // Item 1 succeeds immediately
    expect(results[0]).toEqual({ index: 0, status: 'success', value: 2, attempts: 1 });
    // Item 2 fails permanently - should NOT be retried (only 1 attempt)
    expect(results[1].status).toBe('failed');
    expect(results[1].attempts).toBe(1);
    expect(results[1].error).toBe(permanentError);
    // Item 3 fails with retryable error - should be retried (3 attempts)
    expect(results[2].status).toBe('failed');
    expect(results[2].attempts).toBe(3);
    expect(results[2].error).toBe(retryableError);

    // shouldRetry should have been called for each failed item on each attempt
    expect(shouldRetry).toHaveBeenCalled();
  });

  describe('concurrency option', () => {
    /** Let queued promise continuations run. No timers involved. */
    async function flush(): Promise<void> {
      for (let i = 0; i < 50; i++) {
        await Promise.resolve();
      }
    }

    it('rejects with RangeError for concurrency below 1, even with no items, and never calls fn', async () => {
      const fn = vi.fn((item: number) => Promise.resolve(item));

      await expect(withParallelRetry([], fn, { concurrency: 0 })).rejects.toThrow(RangeError);
      expect(fn).not.toHaveBeenCalled();
    });

    it('keeps at most `concurrency` items in flight and returns index-aligned results', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const release: Array<() => void> = [];
      const fn = vi.fn(
        (item: number) =>
          new Promise<number>(resolve => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            release.push(() => {
              inFlight--;
              resolve(item * 10);
            });
          })
      );

      const pending = withParallelRetry([0, 1, 2, 3, 4, 5], fn, {
        maxAttempts: 1,
        concurrency: 2,
      });

      await flush();
      expect(release).toHaveLength(2);

      while (release.length > 0) {
        release.shift()?.();
        await flush();
      }

      const results = await pending;
      expect(maxInFlight).toBe(2);
      expect(results.map(r => r.index)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(results.map(r => r.value)).toEqual([0, 10, 20, 30, 40, 50]);
      expect(results.every(r => r.status === 'success' && r.attempts === 1)).toBe(true);
    });

    it('applies the bound to a retry attempt as well as the first', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const callsPerItem = new Map<number, number>();
      const queue: Array<{ item: number; fail: boolean; settle: () => void }> = [];
      const fn = vi.fn(
        (item: number) =>
          new Promise<number>((resolve, reject) => {
            const calls = (callsPerItem.get(item) ?? 0) + 1;
            callsPerItem.set(item, calls);
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            // Odd items fail on their first attempt only, so they are retried in attempt 2.
            const fail = item % 2 === 1 && calls === 1;
            queue.push({
              item,
              fail,
              settle: () => {
                inFlight--;
                if (fail) {
                  reject(new Error(`item ${item} failed once`));
                } else {
                  resolve(item * 10);
                }
              },
            });
          })
      );

      const pending = withParallelRetry([0, 1, 2, 3, 4, 5], fn, {
        maxAttempts: 3,
        concurrency: 2,
      });

      await flush();
      while (queue.length > 0) {
        queue.shift()?.settle();
        await flush();
      }

      const results = await pending;
      expect(maxInFlight).toBe(2);
      // 6 first-attempt calls plus 3 retries for the odd items.
      expect(fn).toHaveBeenCalledTimes(9);
      expect(results.map(r => r.index)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(results.map(r => r.value)).toEqual([0, 10, 20, 30, 40, 50]);
      expect(results[1].attempts).toBe(2);
      expect(results[3].attempts).toBe(2);
      expect(results[5].attempts).toBe(2);
      expect(results[0].attempts).toBe(1);
    });

    it('starts every item at once when concurrency is omitted', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const release: Array<() => void> = [];
      const fn = vi.fn(
        (item: number) =>
          new Promise<number>(resolve => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            release.push(() => {
              inFlight--;
              resolve(item);
            });
          })
      );

      const pending = withParallelRetry([0, 1, 2, 3, 4, 5], fn, { maxAttempts: 1 });

      await flush();
      expect(maxInFlight).toBe(6);

      while (release.length > 0) {
        release.shift()?.();
        await flush();
      }
      const results = await pending;
      expect(results.every(r => r.status === 'success')).toBe(true);
    });
  });

  describe('classifyResult and retryDelayMs', () => {
    it('retries items classified as retry, preserves value when still failing, and logs honest failedCount', async () => {
      const items = ['ok', 'flaky', 'exhausted'];
      const calls: Record<string, number> = { ok: 0, flaky: 0, exhausted: 0 };

      const fn = vi.fn(async (item: string) => {
        calls[item]++;
        if (item === 'flaky' && calls[item] === 1) {
          return { ok: false, text: '[Image placeholder]' };
        }
        if (item === 'exhausted') {
          return { ok: false, text: '[Image still unavailable]' };
        }
        return { ok: true, text: 'Real description' };
      });

      const promise = withParallelRetry(items, fn, {
        maxAttempts: 2,
        logger: mockLogger,
        operationName: 'Vision test',
        classifyResult: value => (value.ok ? 'success' : 'retry'),
      });

      await vi.runAllTimersAsync();
      const results = await promise;

      expect(results[0]).toEqual({
        index: 0,
        status: 'success',
        value: { ok: true, text: 'Real description' },
        attempts: 1,
      });
      expect(results[1]).toEqual({
        index: 1,
        status: 'success',
        value: { ok: true, text: 'Real description' },
        attempts: 2,
      });
      expect(results[2]).toEqual({
        index: 2,
        status: 'failed',
        value: { ok: false, text: '[Image still unavailable]' },
        attempts: 2,
      });
      expect(fn).toHaveBeenCalledTimes(5);
      expect(mockLogger.info).toHaveBeenCalledWith(
        { attempt: 1, successCount: 1, failedCount: 2 },
        '[ParallelRetry] Vision test attempt 1 complete: 1/3 succeeded'
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        { attempt: 2, successCount: 2, failedCount: 1 },
        '[ParallelRetry] Vision test attempt 2 complete: 2/3 succeeded'
      );
    });

    it('does not retry items classified as failed and still counts them in failedCount', async () => {
      const fn = vi.fn(async (item: string) => ({ ok: item === 'good', label: item }));

      const promise = withParallelRetry(['good', 'perm'], fn, {
        maxAttempts: 3,
        logger: mockLogger,
        operationName: 'Permanent test',
        classifyResult: value => (value.ok ? 'success' : 'failed'),
      });

      await vi.runAllTimersAsync();
      const results = await promise;

      expect(fn).toHaveBeenCalledTimes(2);
      expect(results[1]).toEqual({
        index: 1,
        status: 'failed',
        value: { ok: false, label: 'perm' },
        attempts: 1,
      });
      expect(mockLogger.info).toHaveBeenCalledWith(
        { attempt: 1, successCount: 1, failedCount: 1 },
        '[ParallelRetry] Permanent test attempt 1 complete: 1/2 succeeded'
      );
    });

    it('waits retryDelayMs before starting the next retry round', async () => {
      let calls = 0;
      const fn = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return { ok: false };
        }
        return { ok: true };
      });

      const promise = withParallelRetry(['a'], fn, {
        maxAttempts: 2,
        retryDelayMs: 1000,
        classifyResult: value => (value.ok ? 'success' : 'retry'),
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);

      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      const results = await promise;
      expect(calls).toBe(2);
      expect(results[0].status).toBe('success');
      expect(results[0].attempts).toBe(2);
    });

    it.each([-1, Number.NaN])(
      'rejects with RangeError for invalid retryDelayMs %s',
      async retryDelayMs => {
        const fn = vi.fn(async (item: number) => item);
        await expect(withParallelRetry([], fn, { retryDelayMs })).rejects.toThrow(RangeError);
        expect(fn).not.toHaveBeenCalled();
      }
    );

    it('clears stale error when a thrown attempt succeeds on retry', async () => {
      let calls = 0;
      const fn = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          throw new Error('transient boom');
        }
        return { ok: true };
      });

      const promise = withParallelRetry(['a'], fn, {
        maxAttempts: 2,
        classifyResult: value => (value.ok ? 'success' : 'retry'),
      });

      await vi.runAllTimersAsync();
      const results = await promise;
      expect(results[0].status).toBe('success');
      expect(results[0].value).toEqual({ ok: true });
      expect(results[0].error).toBeUndefined();
      expect(results[0].attempts).toBe(2);
    });

    it('clears stale value when a retry-classified placeholder later throws', async () => {
      let calls = 0;
      const secondError = new Error('permanent throw');
      const fn = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return { ok: false, text: 'attempt 1 placeholder' };
        }
        throw secondError;
      });

      const promise = withParallelRetry(['a'], fn, {
        maxAttempts: 2,
        classifyResult: value => (value.ok ? 'success' : 'retry'),
        shouldRetry: () => false,
      });

      await vi.runAllTimersAsync();
      const results = await promise;
      expect(results[0].status).toBe('failed');
      expect(results[0].value).toBeUndefined();
      expect(results[0].error).toBe(secondError);
      expect(results[0].attempts).toBe(2);
    });
  });
});
