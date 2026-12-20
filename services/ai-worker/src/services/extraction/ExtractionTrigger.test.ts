import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import {
  COMPARE_AND_TRIM_LUA,
  ExtractionTrigger,
  RPUSH_WITH_EXPIRE_LUA,
} from './ExtractionTrigger.js';
import { JobType } from '@tzurot/common-types/constants/queue';
import { generateFactExtractionJobUuid } from '@tzurot/common-types/utils/deterministicUuid';

const CHANNEL = 'chan-1';
const PERSONALITY = '4f9b0f66-0000-4000-8000-0000000000aa';
const MEM = (n: number): string =>
  `4f9b0f66-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

interface Mocks {
  redis: Redis;
  queue: Queue;
  evalMock: ReturnType<typeof vi.fn>;
  lrangeMock: ReturnType<typeof vi.fn>;
  addMock: ReturnType<typeof vi.fn>;
}

function makeMocks(evalResult: number, pendingIds: string[]): Mocks {
  const evalMock = vi.fn().mockImplementation((script: string) => {
    if (script === RPUSH_WITH_EXPIRE_LUA) {
      return Promise.resolve(evalResult);
    }
    return Promise.resolve(pendingIds.length);
  });
  const lrangeMock = vi.fn().mockResolvedValue(pendingIds);
  const addMock = vi.fn().mockResolvedValue({ id: 'job-1' });
  return {
    redis: { eval: evalMock, lrange: lrangeMock } as unknown as Redis,
    queue: { add: addMock } as unknown as Queue,
    evalMock,
    lrangeMock,
    addMock,
  };
}

/**
 * In-memory Redis list stub implementing the exact semantics of
 * `RPUSH_WITH_EXPIRE_LUA`, `LRANGE`, and `COMPARE_AND_TRIM_LUA` so race tests
 * exercise real list prefix matching and trimming instead of mock return values.
 */
function makeStatefulRedis(): {
  redis: Redis;
  lists: Map<string, string[]>;
  ttls: Map<string, number>;
  expireCalls: { key: string; ttl: number }[];
} {
  const lists = new Map<string, string[]>();
  const ttls = new Map<string, number>();
  const expireCalls: { key: string; ttl: number }[] = [];
  const redis = {
    eval: vi.fn(async (script: string, _numKeys: number, key: string, ...args: string[]) => {
      if (script === RPUSH_WITH_EXPIRE_LUA) {
        const list = lists.get(key) ?? [];
        list.push(args[0]);
        lists.set(key, list);
        if (list.length === 1) {
          const ttl = Number(args[1]);
          ttls.set(key, ttl);
          expireCalls.push({ key, ttl });
        }
        return list.length;
      }
      if (script === COMPARE_AND_TRIM_LUA) {
        const ttl = Number(args[0]);
        const prefix = args.slice(1);
        const list = lists.get(key) ?? [];
        const n = prefix.length;
        if (n <= 0 || list.length < n) {
          return 0;
        }
        for (let i = 0; i < n; i++) {
          if (list[i] !== prefix[i]) {
            return 0;
          }
        }
        const remaining = list.slice(n);
        if (remaining.length === 0) {
          lists.delete(key);
          ttls.delete(key);
        } else {
          lists.set(key, remaining);
          if (ttl > 0) {
            ttls.set(key, ttl);
            expireCalls.push({ key, ttl });
          }
        }
        return n;
      }
      throw new Error('Unexpected Lua script');
    }),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) ?? [];
      const end = stop < 0 ? list.length + stop + 1 : stop + 1;
      return list.slice(start, end);
    }),
  } as unknown as Redis;
  return { redis, lists, ttls, expireCalls };
}

describe('ExtractionTrigger', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('accumulates below threshold without enqueueing or trimming', async () => {
    const m = makeMocks(2, []);
    const trigger = new ExtractionTrigger(m.redis, m.queue, () => 6);

    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(1));

    expect(m.evalMock).toHaveBeenCalledTimes(1);
    expect(m.addMock).not.toHaveBeenCalled();
  });

  it('the runtime kill switch stops counting AND enqueueing per fire — and re-arms without a rebuild', async () => {
    const m = makeMocks(6, [MEM(1), MEM(2), MEM(3), MEM(4), MEM(5), MEM(6)]);
    let enabled = false;
    const trigger = new ExtractionTrigger(
      m.redis,
      m.queue,
      () => 6,
      () => enabled
    );

    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(1));
    expect(m.evalMock).not.toHaveBeenCalled(); // disabled: episode not even counted
    expect(m.addMock).not.toHaveBeenCalled();

    enabled = true; // admin flips the setting — same instance, next fire is live
    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(6));
    expect(m.evalMock).toHaveBeenCalledTimes(2); // RPUSH + COMPARE_AND_TRIM
    expect(m.addMock).toHaveBeenCalledTimes(1);
  });

  it('enqueues the batch at threshold with a full-list deterministic jobId and compare-trims the prefix', async () => {
    const ids = [MEM(1), MEM(2), MEM(3), MEM(4), MEM(5), MEM(6)];
    const m = makeMocks(6, ids);
    const trigger = new ExtractionTrigger(m.redis, m.queue, () => 6);

    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(6));

    const expectedJobId = generateFactExtractionJobUuid(CHANNEL, PERSONALITY, ids);
    expect(m.addMock).toHaveBeenCalledWith(
      JobType.FactExtraction,
      expect.objectContaining({
        jobType: JobType.FactExtraction,
        channelId: CHANNEL,
        personalityId: PERSONALITY,
        sourceMemoryIds: ids,
        windowStart: MEM(1),
      }),
      expect.objectContaining({ jobId: expectedJobId })
    );
    expect(m.evalMock).toHaveBeenCalledWith(
      COMPARE_AND_TRIM_LUA,
      1,
      expect.stringContaining(`${CHANNEL}:${PERSONALITY}`),
      String(7 * 24 * 60 * 60),
      ...ids
    );
  });

  it('AC #5: an episode arriving between enqueue and list-trim survives in the list, refreshes TTL, and is extracted once', async () => {
    const { redis, lists, ttls, expireCalls } = makeStatefulRedis();
    const enqueuedBatches: { ids: string[]; jobId: string }[] = [];
    let injectConcurrentEpisode = false;

    const queue = {
      add: vi.fn(
        async (_name: string, data: { sourceMemoryIds: string[] }, opts: { jobId: string }) => {
          enqueuedBatches.push({ ids: [...data.sourceMemoryIds], jobId: opts.jobId });
          if (injectConcurrentEpisode) {
            injectConcurrentEpisode = false;
            // Episode MEM(3) arrives AFTER LRANGE/queue.add of [MEM(1), MEM(2)]
            // and BEFORE COMPARE_AND_TRIM runs. With the old DEL, MEM(3) was wiped.
            const key = [...lists.keys()][0];
            lists.get(key)?.push(MEM(3));
          }
          return { id: opts.jobId };
        }
      ),
    } as unknown as Queue;

    const trigger = new ExtractionTrigger(redis, queue, () => 2);

    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(1));
    injectConcurrentEpisode = true;
    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(2));

    // First batch enqueued [MEM(1), MEM(2)], and MEM(3) survived compare-and-trim.
    expect(enqueuedBatches).toEqual([
      {
        ids: [MEM(1), MEM(2)],
        jobId: generateFactExtractionJobUuid(CHANNEL, PERSONALITY, [MEM(1), MEM(2)]),
      },
    ]);
    const key = [...lists.keys()][0];
    expect(lists.get(key)).toEqual([MEM(3)]);
    // Partial trim refreshed the 7-day TTL (1st EXPIRE on initial RPUSH, 2nd on partial trim).
    expect(ttls.get(key)).toBe(7 * 24 * 60 * 60);
    expect(expireCalls).toHaveLength(2);

    // Next episode MEM(4) reaches threshold 2 → enqueues [MEM(3), MEM(4)]!
    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(4));
    expect(enqueuedBatches[1]).toEqual({
      ids: [MEM(3), MEM(4)],
      jobId: generateFactExtractionJobUuid(CHANNEL, PERSONALITY, [MEM(3), MEM(4)]),
    });
    expect(lists.size).toBe(0);
    // Full trim emptied the key without firing a spurious EXPIRE.
    expect(expireCalls).toHaveLength(2);
  });

  it('AC #5: crash between enqueue and trim + new episode gets a DISTINCT jobId (not dropped by BullMQ dedup)', async () => {
    const ids = [MEM(1), MEM(2), MEM(3), MEM(4), MEM(5), MEM(6)];
    const first = makeMocks(6, ids);
    const t1 = new ExtractionTrigger(first.redis, first.queue, () => 6);
    await t1.recordEpisode(CHANNEL, PERSONALITY, MEM(6));

    // Exact retry of the same list still dedups to the same jobId.
    const exactRetry = makeMocks(6, ids);
    const tRetry = new ExtractionTrigger(exactRetry.redis, exactRetry.queue, () => 6);
    await tRetry.recordEpisode(CHANNEL, PERSONALITY, MEM(6));

    // Crash before trim: MEM(7) joins the list — jobId MUST differ so BullMQ
    // does not drop MEM(7) as a duplicate of the [1..6] job.
    const widened = makeMocks(7, [...ids, MEM(7)]);
    const t2 = new ExtractionTrigger(widened.redis, widened.queue, () => 6);
    await t2.recordEpisode(CHANNEL, PERSONALITY, MEM(7));

    const jobId1 = first.addMock.mock.calls[0][2].jobId as string;
    const jobIdRetry = exactRetry.addMock.mock.calls[0][2].jobId as string;
    const jobIdWidened = widened.addMock.mock.calls[0][2].jobId as string;
    expect(jobIdRetry).toBe(jobId1);
    expect(jobIdWidened).not.toBe(jobId1);
  });

  it('skips cleanly when another process already flushed the batch', async () => {
    const m = makeMocks(6, []);
    const trigger = new ExtractionTrigger(m.redis, m.queue, () => 6);

    await trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(6));

    expect(m.addMock).not.toHaveBeenCalled();
    expect(m.evalMock).toHaveBeenCalledTimes(1); // RPUSH only, no trim
  });

  it('never throws — Redis failure degrades to a warn', async () => {
    const evalMock = vi.fn().mockRejectedValue(new Error('redis down'));
    const redis = { eval: evalMock, lrange: vi.fn() } as unknown as Redis;
    const queue = { add: vi.fn() } as unknown as Queue;
    const trigger = new ExtractionTrigger(redis, queue, () => 6);

    await expect(trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(1))).resolves.toBeUndefined();
  });

  it('never throws — queue failure after threshold degrades to a warn (no trim, batch retries)', async () => {
    const ids = [MEM(1), MEM(2), MEM(3), MEM(4), MEM(5), MEM(6)];
    const m = makeMocks(6, ids);
    vi.mocked(m.queue.add).mockRejectedValue(new Error('queue down'));
    const trigger = new ExtractionTrigger(m.redis, m.queue, () => 6);

    await expect(trigger.recordEpisode(CHANNEL, PERSONALITY, MEM(6))).resolves.toBeUndefined();
    // Only RPUSH ran — COMPARE_AND_TRIM must NOT run when queue.add failed.
    expect(m.evalMock).toHaveBeenCalledTimes(1);
  });
});
