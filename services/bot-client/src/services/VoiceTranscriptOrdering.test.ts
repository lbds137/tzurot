/**
 * Unit tests for VoiceTranscriptOrdering
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VoiceTranscriptOrdering } from './VoiceTranscriptOrdering.js';

describe('VoiceTranscriptOrdering', () => {
  const MAX_WAIT_MS = 240_000;
  let ordering: VoiceTranscriptOrdering;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    ordering = new VoiceTranscriptOrdering(MAX_WAIT_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers in-order completions immediately with zero delay', async () => {
    const delivered: string[] = [];
    const s1 = ordering.register('chan-1', '1001', 1_000);
    const s2 = ordering.register('chan-1', '1002', 2_000);

    await ordering.deliver(s1, async () => {
      delivered.push('first');
    });
    await ordering.deliver(s2, async () => {
      delivered.push('second');
    });

    expect(delivered).toEqual(['first', 'second']);
    expect(ordering.getStats()).toEqual({ channelCount: 0, totalPending: 0, totalBuffered: 0 });
  });

  it('holds newer completions until earlier pending slots finish', async () => {
    const delivered: string[] = [];
    const s1 = ordering.register('chan-1', '1001', 1_000);
    const s2 = ordering.register('chan-1', '1002', 2_000);

    const p2 = ordering.deliver(s2, async () => {
      delivered.push('second');
    });

    await Promise.resolve();
    expect(delivered).toEqual([]);
    expect(ordering.getStats()).toEqual({ channelCount: 1, totalPending: 2, totalBuffered: 1 });

    const p1 = ordering.deliver(s1, async () => {
      delivered.push('first');
    });

    await Promise.all([p1, p2]);
    expect(delivered).toEqual(['first', 'second']);
    expect(ordering.getStats()).toEqual({ channelCount: 0, totalPending: 0, totalBuffered: 0 });
  });

  it('breaks same-millisecond ties by Discord snowflake ID', async () => {
    const delivered: string[] = [];
    // Register higher snowflake first with the exact same timestamp.
    const newer = ordering.register('chan-1', '100000000000000002', 5_000);
    const older = ordering.register('chan-1', '100000000000000001', 5_000);

    const pNewer = ordering.deliver(newer, async () => {
      delivered.push('newer');
    });
    await Promise.resolve();
    expect(delivered).toEqual([]);

    const pOlder = ordering.deliver(older, async () => {
      delivered.push('older');
    });

    await Promise.all([pOlder, pNewer]);
    expect(delivered).toEqual(['older', 'newer']);
  });

  it('falls back to monotonic registration order when message IDs are omitted or non-numeric', async () => {
    const delivered: string[] = [];
    const s1 = ordering.register('chan-1', undefined, 5_000);
    const s2 = ordering.register('chan-1', 'non-numeric-id', 5_000);

    const p2 = ordering.deliver(s2, async () => {
      delivered.push('first-registered-second');
    });
    await Promise.resolve();
    expect(delivered).toEqual([]);

    const p1 = ordering.deliver(s1, async () => {
      delivered.push('first-registered');
    });

    await Promise.all([p1, p2]);
    expect(delivered).toEqual(['first-registered', 'first-registered-second']);
  });

  it('orders older-timestamp message registered second ahead of newer-timestamp message', async () => {
    const delivered: string[] = [];
    const newer = ordering.register('chan-1', '2002', 2_000);
    const older = ordering.register('chan-1', '2001', 1_000);

    const pNewer = ordering.deliver(newer, async () => {
      delivered.push('newer');
    });
    await Promise.resolve();
    expect(delivered).toEqual([]);

    const pOlder = ordering.deliver(older, async () => {
      delivered.push('older');
    });

    await Promise.all([pOlder, pNewer]);
    expect(delivered).toEqual(['older', 'newer']);
  });

  it('keeps independent channels (including distinct DMs) isolated', async () => {
    const delivered: string[] = [];
    ordering.register('dm-user-1', '1001', 1_000);
    const dm1Second = ordering.register('dm-user-1', '1002', 2_000);
    const dm2First = ordering.register('dm-user-2', '2001', 3_000);

    const pDm1Second = ordering.deliver(dm1Second, async () => {
      delivered.push('dm1-second');
    });
    await ordering.deliver(dm2First, async () => {
      delivered.push('dm2-first');
    });

    expect(delivered).toEqual(['dm2-first']);

    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    await pDm1Second;
    expect(delivered).toEqual(['dm2-first', 'dm1-second']);
  });

  it('releases after maxWaitMs, evicts the stuck predecessor for later clips, and still posts a late predecessor', async () => {
    const delivered: string[] = [];
    const s1 = ordering.register('chan-1', '1001', 1_000);
    const s2 = ordering.register('chan-1', '1002', 2_000);

    const p2 = ordering.deliver(s2, async () => {
      delivered.push('second');
    });

    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS - 1);
    expect(delivered).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await p2;
    expect(delivered).toEqual(['second']);
    // s1 was evicted when s2 timed out.
    expect(ordering.getStats()).toEqual({ channelCount: 0, totalPending: 0, totalBuffered: 0 });

    // A third clip arrives while s1 is still missing; it must post immediately
    // rather than waiting another full MAX_WAIT_MS.
    const s3 = ordering.register('chan-1', '1003', 3_000);
    await ordering.deliver(s3, async () => {
      delivered.push('third');
    });
    expect(delivered).toEqual(['second', 'third']);

    // If s1 eventually finishes, it still delivers immediately (never dropped).
    await ordering.deliver(s1, async () => {
      delivered.push('late-first');
    });
    expect(delivered).toEqual(['second', 'third', 'late-first']);
  });

  it('unblocks waiting clips immediately when release() is called and stays idempotent', async () => {
    const delivered: string[] = [];
    const s1 = ordering.register('chan-1', '1001', 1_000);
    const s2 = ordering.register('chan-1', '1002', 2_000);

    const p2 = ordering.deliver(s2, async () => {
      delivered.push('second');
    });
    await Promise.resolve();
    expect(delivered).toEqual([]);

    ordering.release(s1);
    ordering.release(s1); // idempotent second release

    await p2;
    expect(delivered).toEqual(['second']);
    expect(ordering.getStats()).toEqual({ channelCount: 0, totalPending: 0, totalBuffered: 0 });
  });

  it('rejects only the failing entry while still delivering subsequent queued clips', async () => {
    const delivered: string[] = [];
    const s1 = ordering.register('chan-1', '1001', 1_000);
    const s2 = ordering.register('chan-1', '1002', 2_000);

    const p2 = ordering.deliver(s2, async () => {
      delivered.push('second');
    });
    const p1 = ordering.deliver(s1, async () => {
      throw new Error('discord reply failed');
    });

    await expect(p1).rejects.toThrow('discord reply failed');
    await p2;
    expect(delivered).toEqual(['second']);
    expect(ordering.getStats()).toEqual({ channelCount: 0, totalPending: 0, totalBuffered: 0 });
  });

  it('shutdown() awaits an in-flight drain without double-delivering and flushes remaining buffered entries in order', async () => {
    const delivered: string[] = [];
    let releaseFirstPost!: () => void;

    const s1 = ordering.register('chan-1', '1001', 1_000);
    ordering.register('chan-1', '1002', 2_000); // still pending (never delivered)
    const s3 = ordering.register('chan-1', '1003', 3_000);

    const p1 = ordering.deliver(
      s1,
      () =>
        new Promise<void>(resolve => {
          delivered.push('first-start');
          releaseFirstPost = () => {
            delivered.push('first-end');
            resolve();
          };
        })
    );
    const p3 = ordering.deliver(s3, async () => {
      delivered.push('third');
    });

    // Wait for drain to enter s1's postFn.
    await Promise.resolve();
    expect(delivered).toEqual(['first-start']);

    const shutdownPromise = ordering.shutdown();
    // Complete s1 while shutdown is waiting on the in-flight lock.
    releaseFirstPost();

    await Promise.all([p1, p3, shutdownPromise]);
    expect(delivered).toEqual(['first-start', 'first-end', 'third']);
    expect(ordering.getStats()).toEqual({ channelCount: 0, totalPending: 0, totalBuffered: 0 });
  });
});
