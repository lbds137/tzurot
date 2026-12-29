/**
 * Unit tests for KeyedSerialQueue
 */

import { describe, it, expect } from 'vitest';
import { KeyedSerialQueue } from './channelQueueLock.js';

describe('KeyedSerialQueue', () => {
  it('runs same-key passes strictly sequentially without interleaving', async () => {
    const queue = new KeyedSerialQueue();
    const events: string[] = [];
    let releaseFirst!: () => void;

    const p1 = queue.run(
      'chan-1',
      () =>
        new Promise<void>(resolve => {
          events.push('1-start');
          releaseFirst = () => {
            events.push('1-end');
            resolve();
          };
        })
    );
    const p2 = queue.run('chan-1', async () => {
      events.push('2-start');
      events.push('2-end');
    });

    await Promise.resolve();
    expect(events).toEqual(['1-start']);

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(events).toEqual(['1-start', '1-end', '2-start', '2-end']);
  });

  it('runs different keys concurrently', async () => {
    const queue = new KeyedSerialQueue();
    const events: string[] = [];
    let releaseA!: () => void;

    const pA = queue.run(
      'chan-a',
      () =>
        new Promise<void>(resolve => {
          events.push('a-start');
          releaseA = () => {
            events.push('a-end');
            resolve();
          };
        })
    );
    const pB = queue.run('chan-b', async () => {
      events.push('b-done');
    });

    await pB;
    expect(events).toEqual(['a-start', 'b-done']);

    releaseA();
    await pA;
    expect(events).toEqual(['a-start', 'b-done', 'a-end']);
  });

  it('rejects only the failing pass without blocking subsequent passes on the same key', async () => {
    const queue = new KeyedSerialQueue();
    const events: string[] = [];

    const p1 = queue.run('chan-1', async () => {
      events.push('1-fail');
      throw new Error('boom');
    });
    const p2 = queue.run('chan-1', async () => {
      events.push('2-ok');
    });

    await expect(p1).rejects.toThrow('boom');
    await p2;
    expect(events).toEqual(['1-fail', '2-ok']);
  });

  it('drainAll() awaits all in-flight passes across keys and resolves immediately when idle', async () => {
    const queue = new KeyedSerialQueue();
    await queue.drainAll();

    const events: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;

    const pA = queue.run(
      'chan-a',
      () =>
        new Promise<void>(resolve => {
          releaseA = () => {
            events.push('a-done');
            resolve();
          };
        })
    );
    const pB = queue.run(
      'chan-b',
      () =>
        new Promise<void>(resolve => {
          releaseB = () => {
            events.push('b-done');
            resolve();
          };
        })
    );

    let drained = false;
    const drainPromise = queue.drainAll().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    releaseA();
    await pA;
    expect(drained).toBe(false);

    releaseB();
    await Promise.all([pB, drainPromise]);
    expect(drained).toBe(true);
    expect(events).toEqual(['a-done', 'b-done']);
  });
});
