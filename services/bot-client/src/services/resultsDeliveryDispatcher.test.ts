import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseDeliveryEntry, ResultsDeliveryDispatcher } from './resultsDeliveryDispatcher.js';

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('ResultsDeliveryDispatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches distinct channels concurrently so a slow channel does not block another', async () => {
    const dispatcher = new ResultsDeliveryDispatcher({ canDispatch: () => true });
    const finishA = createDeferred();
    const events: string[] = [];

    expect(
      dispatcher.enqueue({
        messageId: '1-0',
        channelKey: 'ch-a',
        run: async () => {
          events.push('start:a');
          await finishA.promise;
          events.push('end:a');
        },
      })
    ).toBe(true);

    expect(
      dispatcher.enqueue({
        messageId: '2-0',
        channelKey: 'ch-b',
        run: async () => {
          events.push('start:b');
          events.push('end:b');
        },
      })
    ).toBe(true);

    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual(['start:a', 'start:b', 'end:b']);
    expect(dispatcher.activeDeliveryCount).toBe(1);
    expect(dispatcher.isInFlight('1-0')).toBe(true);
    expect(dispatcher.isInFlight('2-0')).toBe(false);

    finishA.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual(['start:a', 'start:b', 'end:b', 'end:a']);
    expect(dispatcher.activeDeliveryCount).toBe(0);
    expect(dispatcher.isInFlight('1-0')).toBe(false);
  });

  it('serializes deliveries strictly FIFO within the same channel', async () => {
    const dispatcher = new ResultsDeliveryDispatcher({ canDispatch: () => true });
    const finish1 = createDeferred();
    const finish2 = createDeferred();
    const events: string[] = [];

    dispatcher.enqueue({
      messageId: '1-0',
      channelKey: 'ch-a',
      run: async () => {
        events.push('start:1');
        await finish1.promise;
        events.push('end:1');
      },
    });
    dispatcher.enqueue({
      messageId: '2-0',
      channelKey: 'ch-a',
      run: async () => {
        events.push('start:2');
        await finish2.promise;
        events.push('end:2');
      },
    });
    dispatcher.enqueue({
      messageId: '3-0',
      channelKey: 'ch-a',
      run: async () => {
        events.push('start:3');
        events.push('end:3');
      },
    });

    await Promise.resolve();
    expect(events).toEqual(['start:1']);
    expect(dispatcher.activeDeliveryCount).toBe(1);

    finish1.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['start:1', 'end:1', 'start:2']);
    expect(dispatcher.activeDeliveryCount).toBe(1);

    finish2.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
    expect(dispatcher.activeDeliveryCount).toBe(0);
  });

  it('enforces maxConcurrency across channels and dispatches queued channel once a slot frees', async () => {
    const dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: 2,
      canDispatch: () => true,
    });
    const finishA = createDeferred();
    const finishB = createDeferred();
    const finishC = createDeferred();
    const started: string[] = [];

    dispatcher.enqueue({
      messageId: '1-0',
      channelKey: 'ch-a',
      run: async () => {
        started.push('a');
        await finishA.promise;
      },
    });
    dispatcher.enqueue({
      messageId: '2-0',
      channelKey: 'ch-b',
      run: async () => {
        started.push('b');
        await finishB.promise;
      },
    });
    dispatcher.enqueue({
      messageId: '3-0',
      channelKey: 'ch-c',
      run: async () => {
        started.push('c');
        await finishC.promise;
      },
    });

    expect(started).toEqual(['a', 'b']);
    expect(dispatcher.activeDeliveryCount).toBe(2);
    expect(dispatcher.hasCapacity).toBe(false);

    finishA.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual(['a', 'b', 'c']);
    expect(dispatcher.activeDeliveryCount).toBe(2);

    finishB.resolve();
    finishC.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(dispatcher.activeDeliveryCount).toBe(0);
    expect(dispatcher.hasCapacity).toBe(true);
  });

  it('deduplicates both active and queued messageIds and allows re-enqueue after completion', async () => {
    const dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: 1,
      canDispatch: () => true,
    });
    const finish1 = createDeferred();
    const finish2 = createDeferred();
    const run1 = vi.fn(async () => {
      await finish1.promise;
    });
    const run2 = vi.fn(async () => {
      await finish2.promise;
    });
    const run1Retry = vi.fn().mockResolvedValue(undefined);

    expect(dispatcher.enqueue({ messageId: '1-0', channelKey: 'ch-a', run: run1 })).toBe(true);
    expect(dispatcher.enqueue({ messageId: '2-0', channelKey: 'ch-b', run: run2 })).toBe(true);

    expect(dispatcher.isInFlight('1-0')).toBe(true);
    expect(dispatcher.isInFlight('2-0')).toBe(true);
    expect(dispatcher.enqueue({ messageId: '1-0', channelKey: 'ch-a', run: run1 })).toBe(false);
    expect(dispatcher.enqueue({ messageId: '2-0', channelKey: 'ch-b', run: run2 })).toBe(false);
    expect(run1).toHaveBeenCalledTimes(1);
    expect(run2).not.toHaveBeenCalled();

    finish1.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(dispatcher.isInFlight('1-0')).toBe(false);
    expect(dispatcher.isInFlight('2-0')).toBe(true);
    expect(run2).toHaveBeenCalledTimes(1);

    // Re-enqueuing completed messageId succeeds
    expect(dispatcher.enqueue({ messageId: '1-0', channelKey: 'ch-a', run: run1Retry })).toBe(true);

    finish2.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(run1Retry).toHaveBeenCalledTimes(1);
    expect(dispatcher.activeDeliveryCount).toBe(0);
  });

  it('blocks waitForCapacity at maxConcurrency and wakes on completion or wakeWaiters', async () => {
    let active = true;
    const dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: 1,
      canDispatch: () => active,
    });

    // Wake on completion
    const finish1 = createDeferred();
    dispatcher.enqueue({
      messageId: '1-0',
      channelKey: 'ch-a',
      run: async () => {
        await finish1.promise;
      },
    });

    let woke1 = false;
    const wait1 = dispatcher.waitForCapacity().then(() => {
      woke1 = true;
    });
    await Promise.resolve();
    expect(woke1).toBe(false);

    finish1.resolve();
    await wait1;
    expect(woke1).toBe(true);

    // Wake via wakeWaiters() when dispatch stops (also drops unstarted queued items)
    const finish2 = createDeferred();
    const droppedRun = vi.fn().mockResolvedValue(undefined);
    dispatcher.enqueue({
      messageId: '2-0',
      channelKey: 'ch-a',
      run: async () => {
        await finish2.promise;
      },
    });
    dispatcher.enqueue({
      messageId: '3-0',
      channelKey: 'ch-b',
      run: droppedRun,
    });

    let woke2 = false;
    const wait2 = dispatcher.waitForCapacity().then(() => {
      woke2 = true;
    });
    await Promise.resolve();
    expect(woke2).toBe(false);

    active = false;
    dispatcher.wakeWaiters();
    await wait2;

    expect(woke2).toBe(true);
    expect(dispatcher.isInFlight('3-0')).toBe(false);
    expect(droppedRun).not.toHaveBeenCalled();

    finish2.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  it('drain drops queued items, waits for active items, and returns true when drained', async () => {
    let active = true;
    const dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: 1,
      canDispatch: () => active,
    });
    const finishActive = createDeferred();
    const queuedRun = vi.fn().mockResolvedValue(undefined);

    dispatcher.enqueue({
      messageId: '1-0',
      channelKey: 'ch-a',
      run: async () => {
        await finishActive.promise;
      },
    });
    dispatcher.enqueue({
      messageId: '2-0',
      channelKey: 'ch-b',
      run: queuedRun,
    });

    active = false;
    let drainResult: boolean | undefined;
    const drainPromise = dispatcher.drain(5_000).then(result => {
      drainResult = result;
      return result;
    });

    await Promise.resolve();
    expect(dispatcher.isInFlight('2-0')).toBe(false);
    expect(drainResult).toBeUndefined();

    finishActive.resolve();
    await expect(drainPromise).resolves.toBe(true);
    expect(queuedRun).not.toHaveBeenCalled();
    expect(dispatcher.activeDeliveryCount).toBe(0);
  });

  it('drain returns false on timeout without leaking waiters', async () => {
    vi.useFakeTimers();

    const dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: 1,
      canDispatch: () => true,
    });
    const finishSlow = createDeferred();

    dispatcher.enqueue({
      messageId: '1-0',
      channelKey: 'ch-a',
      run: async () => {
        await finishSlow.promise;
      },
    });

    let drained: boolean | undefined;
    const drainPromise = dispatcher.drain(6_000).then(result => {
      drained = result;
      return result;
    });

    await vi.advanceTimersByTimeAsync(5_999);
    expect(drained).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await expect(drainPromise).resolves.toBe(false);

    // Late completion after timeout still cleans up cleanly
    finishSlow.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatcher.activeDeliveryCount).toBe(0);
    expect(dispatcher.isInFlight('1-0')).toBe(false);
  });

  it('ref-counts hasJob across queued, executing, completed, and dropped items', async () => {
    let active = true;
    const dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: 1,
      canDispatch: () => active,
    });
    const finishFirst = createDeferred();
    const finishSecond = createDeferred();

    dispatcher.enqueue({
      messageId: '1-0',
      jobId: 'job-shared',
      channelKey: 'ch-a',
      run: () => finishFirst.promise,
    });
    dispatcher.enqueue({
      messageId: '2-0',
      jobId: 'job-shared',
      channelKey: 'ch-a',
      run: () => finishSecond.promise,
    });
    dispatcher.enqueue({
      messageId: '3-0',
      jobId: 'job-queued',
      channelKey: 'ch-b',
      run: async () => undefined,
    });

    await Promise.resolve();
    expect(dispatcher.hasJob('job-shared')).toBe(true);
    expect(dispatcher.hasJob('job-queued')).toBe(true);
    expect(dispatcher.hasJob('job-missing')).toBe(false);

    dispatcher.dropQueuedItems();
    expect(dispatcher.hasJob('job-queued')).toBe(false);
    // First item for job-shared is still executing after queued duplicate dropped.
    expect(dispatcher.hasJob('job-shared')).toBe(true);

    active = false;
    finishFirst.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatcher.hasJob('job-shared')).toBe(false);
    finishSecond.resolve();
  });
});

describe('parseDeliveryEntry', () => {
  it('classifies trimmed, missing/blank jobId, invalid/missing result, and valid entries', () => {
    expect(parseDeliveryEntry(null)).toEqual({ kind: 'trimmed' });
    expect(parseDeliveryEntry(['result', JSON.stringify({ content: 'hi' })])).toEqual({
      kind: 'missing-job-id',
      jobId: undefined,
    });
    expect(
      parseDeliveryEntry(['jobId', '  ', 'result', JSON.stringify({ content: 'hi' })])
    ).toEqual({
      kind: 'missing-job-id',
      jobId: '  ',
    });
    expect(parseDeliveryEntry(['jobId', 'job-1'])).toEqual({
      kind: 'invalid-result',
      jobId: 'job-1',
      error: expect.any(Error),
    });
    expect(parseDeliveryEntry(['jobId', 'job-1', 'result', '{bad-json'])).toEqual({
      kind: 'invalid-result',
      jobId: 'job-1',
      error: expect.any(SyntaxError),
    });
    expect(
      parseDeliveryEntry([
        'jobId',
        'job-1',
        'result',
        JSON.stringify({ content: 'ok', success: true }),
      ])
    ).toEqual({
      kind: 'valid',
      jobId: 'job-1',
      result: { content: 'ok', success: true },
    });
  });
});
