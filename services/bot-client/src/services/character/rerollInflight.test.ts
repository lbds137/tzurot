import { describe, it, expect, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import { createStatefulRerollRedis } from '../../test/mocks/rerollRedis.mock.js';
import {
  REROLL_BOOT_ID,
  REROLL_INFLIGHT_MIN_AGE_MS,
  REROLL_INFLIGHT_TTL_MS,
  appendInflightExtra,
  buildAbortOnlyInflightRecord,
  buildInflightRecord,
  claimInflight,
  deleteInflight,
  peekInflight,
  scanInflightJobIds,
  toAbortOnlyInflightRecord,
  writeInflight,
  writeInflightIfAbsent,
  type RepairInflightRecord,
} from './rerollInflight.js';

const record: RepairInflightRecord = {
  kind: 'repair',
  jobId: 'job-1',
  rowId: 'row-1',
  attemptId: 'attempt-1',
  bootId: 'boot-old',
  actorId: 'clicker',
  routeKey: '222',
  keepMemoryIds: ['old-mem'],
  channelId: 'chan-1',
  personalityId: 'pers-1',
  rowContent: 'OLD REPLY',
  chunks: [
    { id: '222', before: 'old chunk 1' },
    { id: '223', before: 'old chunk 2' },
  ],
  editedCount: 1,
  extraIds: [],
  newMemoryIds: ['new-mem'],
  newPendingIds: ['new-pend'],
  createdAt: Date.now(),
  writtenAt: Date.now(),
};

describe('record lifetime', () => {
  it('lives at least a day and this process has a boot id', () => {
    expect(REROLL_INFLIGHT_TTL_MS).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
    expect(REROLL_BOOT_ID.length).toBeGreaterThan(0);
  });

  it('is claimed only after the longest live-handler path: three gateway writes and two Discord phases', () => {
    expect(REROLL_INFLIGHT_MIN_AGE_MS).toBeGreaterThanOrEqual(3 * GATEWAY_TIMEOUTS.WRITE);
    expect(REROLL_INFLIGHT_MIN_AGE_MS).toBeLessThan(REROLL_INFLIGHT_TTL_MS);
  });
});

describe('buildInflightRecord', () => {
  const input = {
    jobId: 'job-1',
    rowId: 'row-1',
    attemptId: 'attempt-1',
    actorId: 'clicker',
    routeKey: '222',
    keepMemoryIds: ['old-mem'],
    newMemoryIds: ['new-mem'],
    newPendingIds: ['new-pend'],
    channelId: 'chan-1',
    personalityId: 'pers-1',
    rowContent: 'OLD REPLY',
    liveChunks: [
      { id: '222', content: 'old chunk 1' },
      { id: '223', content: 'old chunk 2' },
      { id: '224', content: 'old chunk 3' },
    ],
  };

  it('stamps this process, keeps every live chunk with its pre-edit text and starts with no extras', () => {
    const built = buildInflightRecord({ ...input, newChunkCount: 3 });

    expect(built.kind).toBe('repair');
    expect(built.bootId).toBe(REROLL_BOOT_ID);
    expect(built.chunks).toEqual([
      { id: '222', before: 'old chunk 1' },
      { id: '223', before: 'old chunk 2' },
      { id: '224', before: 'old chunk 3' },
    ]);
    expect(built.extraIds).toEqual([]);
    // The attempt's reported ids ride along for recovery's abort fallback.
    expect(built.newMemoryIds).toEqual(['new-mem']);
    expect(built.newPendingIds).toEqual(['new-pend']);
    expect(built.createdAt).toBe(built.writtenAt);
    expect(built.createdAt).toBeGreaterThan(0);
    expect(built).not.toHaveProperty('liveChunks');
  });

  it.each([
    [1, 1],
    [3, 3],
    [5, 3],
  ])('a new reply of %i chunks overwrites %i of the 3 live ones', (newChunkCount, edited) => {
    expect(buildInflightRecord({ ...input, newChunkCount }).editedCount).toBe(edited);
  });

  it('preserves hadVoice when provided as true or false and leaves it undefined when omitted', () => {
    expect(buildInflightRecord({ ...input, newChunkCount: 2, hadVoice: true }).hadVoice).toBe(true);
    expect(buildInflightRecord({ ...input, newChunkCount: 2, hadVoice: false }).hadVoice).toBe(
      false
    );
    expect(buildInflightRecord({ ...input, newChunkCount: 2 }).hadVoice).toBeUndefined();
  });
});

describe('toAbortOnlyInflightRecord', () => {
  it('strips repair fields, sets kind abort-only, preserves createdAt, and stamps bootId and writtenAt', () => {
    const createdAt = Date.now() - 60_000;
    const writtenAt = Date.now() - 30_000;
    const repair: RepairInflightRecord = {
      ...record,
      bootId: 'boot-other',
      hadVoice: true,
      extraIds: ['x1'],
      createdAt,
      writtenAt,
    };

    const downgraded = toAbortOnlyInflightRecord(repair);

    expect(downgraded).toEqual({
      kind: 'abort-only',
      jobId: 'job-1',
      rowId: 'row-1',
      attemptId: 'attempt-1',
      bootId: REROLL_BOOT_ID,
      actorId: 'clicker',
      routeKey: '222',
      keepMemoryIds: ['old-mem'],
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      createdAt,
      writtenAt: expect.any(Number),
    });
    expect(downgraded.writtenAt).toBeGreaterThanOrEqual(writtenAt);
    expect('channelId' in downgraded).toBe(false);
    expect('personalityId' in downgraded).toBe(false);
    expect('rowContent' in downgraded).toBe(false);
    expect('chunks' in downgraded).toBe(false);
    expect('editedCount' in downgraded).toBe(false);
    expect('extraIds' in downgraded).toBe(false);
    expect('hadVoice' in downgraded).toBe(false);
  });
});

describe('buildAbortOnlyInflightRecord', () => {
  it('builds a minimal abort-only record with base fields only, this process boot id, and preserved memory ids', () => {
    const built = buildAbortOnlyInflightRecord({
      jobId: 'job-1',
      rowId: 'row-1',
      attemptId: 'attempt-1',
      actorId: 'clicker',
      routeKey: '222',
      keepMemoryIds: ['old-mem'],
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
    });

    expect(built).toEqual({
      kind: 'abort-only',
      jobId: 'job-1',
      rowId: 'row-1',
      attemptId: 'attempt-1',
      bootId: REROLL_BOOT_ID,
      actorId: 'clicker',
      routeKey: '222',
      keepMemoryIds: ['old-mem'],
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      createdAt: expect.any(Number),
      writtenAt: expect.any(Number),
    });
    expect('channelId' in built).toBe(false);
    expect('personalityId' in built).toBe(false);
    expect('rowContent' in built).toBe(false);
    expect('chunks' in built).toBe(false);
    expect('editedCount' in built).toBe(false);
    expect('extraIds' in built).toBe(false);
    expect(built.createdAt).toBe(built.writtenAt);
    expect(built.createdAt).toBeGreaterThan(0);
  });
});

describe('writeInflight / appendInflightExtra / deleteInflight', () => {
  it('stores the record under reroll:inflight:<jobId> with the TTL, stamping writtenAt', async () => {
    const { redis, mocks, store } = createStatefulRerollRedis();
    const fresh = { ...record, createdAt: Date.now(), writtenAt: 0 };

    await expect(writeInflight(redis, fresh)).resolves.toBe(true);

    expect(mocks.set).toHaveBeenCalledWith(
      'reroll:inflight:job-1',
      JSON.stringify(fresh),
      'PX',
      expect.any(Number)
    );
    const ttl = mocks.set.mock.calls[0][3] as number;
    expect(ttl).toBeLessThanOrEqual(REROLL_INFLIGHT_TTL_MS);
    expect(ttl).toBeGreaterThan(REROLL_INFLIGHT_TTL_MS - 5000);
    expect(fresh.writtenAt).toBeGreaterThan(0);
    expect(store.has('reroll:inflight:job-1')).toBe(true);
  });

  it('counts the TTL from createdAt, so a write-back never extends it', async () => {
    const { redis, mocks } = createStatefulRerollRedis();
    const hourOld = { ...record, createdAt: Date.now() - 60 * 60 * 1000 };

    await writeInflight(redis, hourOld);

    const ttl = mocks.set.mock.calls[0][3] as number;
    expect(ttl).toBeLessThanOrEqual(REROLL_INFLIGHT_TTL_MS - 60 * 60 * 1000);
    expect(ttl).toBeGreaterThan(REROLL_INFLIGHT_TTL_MS - 61 * 60 * 1000);
  });

  it('writes nothing for a record past its original expiry', async () => {
    const { redis, mocks, store } = createStatefulRerollRedis();

    await expect(
      writeInflight(redis, { ...record, createdAt: Date.now() - REROLL_INFLIGHT_TTL_MS - 1000 })
    ).resolves.toBe(false);

    expect(mocks.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('peeks a record without claiming it, and answers null for none or for garbage', async () => {
    const { redis, store } = createStatefulRerollRedis({
      'reroll:inflight:job-1': JSON.stringify(record),
      'reroll:inflight:bad': '{not json',
    });

    expect(await peekInflight(redis, 'job-1')).toEqual(record);
    expect(store.has('reroll:inflight:job-1')).toBe(true);
    expect(await peekInflight(redis, 'bad')).toBeNull();
    expect(await peekInflight(redis, 'none')).toBeNull();
  });

  it('rewrites the record with each extra id, in order, mutates the caller copy, and returns true when stored', async () => {
    const { redis, store } = createStatefulRerollRedis();
    const live = { ...record, extraIds: [] as string[] };

    await expect(appendInflightExtra(redis, live, 'x1')).resolves.toBe(true);
    await expect(appendInflightExtra(redis, live, 'x2')).resolves.toBe(true);

    expect(live.extraIds).toEqual(['x1', 'x2']);
    expect(JSON.parse(store.get('reroll:inflight:job-1') as string).extraIds).toEqual(['x1', 'x2']);
  });

  it('appendInflightExtra returns false when the record is expired and writes nothing', async () => {
    const { redis, mocks, store } = createStatefulRerollRedis();
    const expired = {
      ...record,
      createdAt: Date.now() - REROLL_INFLIGHT_TTL_MS - 1000,
      extraIds: [] as string[],
    };

    await expect(appendInflightExtra(redis, expired, 'x1')).resolves.toBe(false);

    expect(expired.extraIds).toEqual(['x1']);
    expect(mocks.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('deletes the record', async () => {
    const { redis, store } = createStatefulRerollRedis({
      'reroll:inflight:job-1': JSON.stringify(record),
    });

    await expect(deleteInflight(redis, 'job-1')).resolves.toBe(true);

    expect(store.size).toBe(0);
  });

  it('never throws when Redis is down', async () => {
    const down = {
      set: vi.fn().mockRejectedValue(new Error('down')),
      del: vi.fn().mockRejectedValue(new Error('down')),
    } as unknown as Redis;

    await expect(writeInflight(down, record)).resolves.toBe(false);
    await expect(writeInflightIfAbsent(down, record)).resolves.toBe(false);
    await expect(appendInflightExtra(down, { ...record, extraIds: [] }, 'x')).resolves.toBe(false);
    await expect(deleteInflight(down, 'job-1')).resolves.toBe(false);
  });
});

describe('writeInflightIfAbsent', () => {
  it('writes with PX NX and returns true when no record exists at the key', async () => {
    const { redis, mocks, store } = createStatefulRerollRedis();
    const fresh = { ...record, createdAt: Date.now(), writtenAt: 0 };

    await expect(writeInflightIfAbsent(redis, fresh)).resolves.toBe(true);

    expect(mocks.set).toHaveBeenCalledWith(
      'reroll:inflight:job-1',
      JSON.stringify(fresh),
      'PX',
      expect.any(Number),
      'NX'
    );
    expect(fresh.writtenAt).toBeGreaterThan(0);
    expect(store.get('reroll:inflight:job-1')).toBe(JSON.stringify(fresh));
  });

  it('returns false and leaves the existing record untouched when the key already exists', async () => {
    const existingRaw = JSON.stringify(record);
    const { redis, store } = createStatefulRerollRedis({
      'reroll:inflight:job-1': existingRaw,
    });
    const abortOnly = buildAbortOnlyInflightRecord({
      jobId: 'job-1',
      rowId: 'row-1',
      attemptId: 'attempt-1',
      actorId: 'clicker',
      routeKey: '222',
      keepMemoryIds: ['old-mem'],
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
    });

    await expect(writeInflightIfAbsent(redis, abortOnly)).resolves.toBe(false);

    expect(store.get('reroll:inflight:job-1')).toBe(existingRaw);
  });

  it('returns false without calling Redis when ttl <= 0', async () => {
    const { redis, mocks, store } = createStatefulRerollRedis();

    await expect(
      writeInflightIfAbsent(redis, {
        ...record,
        createdAt: Date.now() - REROLL_INFLIGHT_TTL_MS - 1000,
      })
    ).resolves.toBe(false);

    expect(mocks.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('returns false and never throws on a Redis error', async () => {
    const down = {
      set: vi.fn().mockRejectedValue(new Error('down')),
    } as unknown as Redis;

    await expect(writeInflightIfAbsent(down, { ...record })).resolves.toBe(false);
  });
});

describe('scanInflightJobIds', () => {
  it('walks every SCAN page and never calls KEYS; ignores other key families', async () => {
    const { redis, mocks } = createStatefulRerollRedis(
      {
        'reroll:inflight:a': '1',
        'reroll:inflight:b': '1',
        'reroll:inflight:c': '1',
        'reroll:job:zzz': '1',
      },
      2
    );

    const ids = await scanInflightJobIds(redis);

    expect(ids.sort()).toEqual(['a', 'b', 'c']);
    expect(mocks.keys).not.toHaveBeenCalled();
    expect(mocks.scan).toHaveBeenCalledTimes(2);
    expect(mocks.scan).toHaveBeenCalledWith('0', 'MATCH', 'reroll:inflight:*', 'COUNT', 100);
  });

  it('returns what it has when Redis fails midway', async () => {
    const failing = { scan: vi.fn().mockRejectedValue(new Error('down')) } as unknown as Redis;

    await expect(scanInflightJobIds(failing)).resolves.toEqual([]);
  });

  it('matches only exact keys when SCAN pattern contains no glob', async () => {
    const { redis } = createStatefulRerollRedis({
      'reroll:inflight:job-1': '1',
      'reroll:inflight:job-10': '1',
      'reroll:inflight:job-1-extra': '1',
    });

    const [cursor, keys] = await redis.scan('0', 'MATCH', 'reroll:inflight:job-1', 'COUNT', 100);

    expect(cursor).toBe('0');
    expect(keys).toEqual(['reroll:inflight:job-1']);
  });
});

describe('claimInflight', () => {
  const key = 'reroll:inflight:job-1';

  it('claims and deletes a record the predicate accepts', async () => {
    const { redis, store } = createStatefulRerollRedis({ [key]: JSON.stringify(record) });

    await expect(claimInflight(redis, 'job-1', r => r.bootId !== 'boot-new')).resolves.toEqual(
      record
    );
    expect(store.size).toBe(0);
  });

  it('leaves a record the predicate refuses where it is (this process boot id)', async () => {
    const own = { ...record, bootId: REROLL_BOOT_ID };
    const { redis, store } = createStatefulRerollRedis({ [key]: JSON.stringify(own) });

    await expect(
      claimInflight(redis, 'job-1', r => r.bootId !== REROLL_BOOT_ID)
    ).resolves.toBeNull();
    expect(store.has(key)).toBe(true);
  });

  it('hands the record to exactly one of two concurrent claimers', async () => {
    const { redis } = createStatefulRerollRedis({ [key]: JSON.stringify(record) });

    const claims = await Promise.all([
      claimInflight(redis, 'job-1', () => true),
      claimInflight(redis, 'job-1', () => true),
    ]);

    expect(claims.filter(claimed => claimed !== null)).toEqual([record]);
  });

  it('puts a record back when the claimed value is not acceptable after all (replaced between peek and claim)', async () => {
    const own = { ...record, bootId: REROLL_BOOT_ID };
    const { redis, store, mocks } = createStatefulRerollRedis({ [key]: JSON.stringify(record) });
    // The peek sees a foreign record; before the claim lands, a live handler of
    // this process rewrites the key.
    mocks.get.mockImplementationOnce(async () => {
      store.set(key, JSON.stringify(own));
      return JSON.stringify(record);
    });

    const claimed = await claimInflight(redis, 'job-1', r => r.bootId !== REROLL_BOOT_ID);

    expect(claimed).toBeNull();
    expect(JSON.parse(store.get(key) as string).bootId).toBe(REROLL_BOOT_ID);
  });

  it('returns null for a missing, malformed or wrong-shaped record, and never throws', async () => {
    await expect(
      claimInflight(createStatefulRerollRedis().redis, 'job-1', () => true)
    ).resolves.toBeNull();
    await expect(
      claimInflight(createStatefulRerollRedis({ [key]: '{not json' }).redis, 'job-1', () => true)
    ).resolves.toBeNull();
    await expect(
      claimInflight(createStatefulRerollRedis({ [key]: '{"rowId":1}' }).redis, 'job-1', () => true)
    ).resolves.toBeNull();
    const down = {
      get: vi.fn().mockRejectedValue(new Error('down')),
      multi: vi.fn(() => {
        throw new Error('down');
      }),
    } as unknown as Redis;
    await expect(claimInflight(down, 'job-1', () => true)).resolves.toBeNull();
  });

  it('accepts a stored abort-only record in peekInflight and claimInflight', async () => {
    const abortOnly = buildAbortOnlyInflightRecord({
      jobId: 'job-1',
      rowId: 'row-1',
      attemptId: 'attempt-1',
      actorId: 'clicker',
      routeKey: '222',
      keepMemoryIds: ['old-mem'],
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
    });
    const { redis, store } = createStatefulRerollRedis({ [key]: JSON.stringify(abortOnly) });

    await expect(peekInflight(redis, 'job-1')).resolves.toEqual(abortOnly);
    await expect(claimInflight(redis, 'job-1', () => true)).resolves.toEqual(abortOnly);
    expect(store.size).toBe(0);
  });

  it('parses a legacy JSON record with no kind field as kind: repair via peekInflight and claimInflight', async () => {
    const legacy = Object.fromEntries(Object.entries(record).filter(([k]) => k !== 'kind'));
    const { redis, store } = createStatefulRerollRedis({ [key]: JSON.stringify(legacy) });

    await expect(peekInflight(redis, 'job-1')).resolves.toEqual(record);
    await expect(claimInflight(redis, 'job-1', () => true)).resolves.toEqual(record);
    expect(store.size).toBe(0);
  });

  it('parses repair records with hadVoice omitted (legacy), true, or false', async () => {
    const withoutHadVoice = { ...record };
    const voiced = { ...record, hadVoice: true };
    const unvoiced = { ...record, hadVoice: false };

    const legacyRedis = createStatefulRerollRedis({ [key]: JSON.stringify(withoutHadVoice) });
    const parsedLegacy = await peekInflight(legacyRedis.redis, 'job-1');
    expect(parsedLegacy).toEqual(withoutHadVoice);
    expect(parsedLegacy?.kind === 'repair' ? parsedLegacy.hadVoice : null).toBeUndefined();

    const voicedRedis = createStatefulRerollRedis({ [key]: JSON.stringify(voiced) });
    await expect(claimInflight(voicedRedis.redis, 'job-1', () => true)).resolves.toEqual(voiced);

    const unvoicedRedis = createStatefulRerollRedis({ [key]: JSON.stringify(unvoiced) });
    await expect(claimInflight(unvoicedRedis.redis, 'job-1', () => true)).resolves.toEqual(
      unvoiced
    );
  });

  it('parses repair records with partial: true as well as omitting partial', async () => {
    const withoutPartial = { ...record };
    const withPartial = { ...record, partial: true };

    const omittedRedis = createStatefulRerollRedis({ [key]: JSON.stringify(withoutPartial) });
    const parsedOmitted = await peekInflight(omittedRedis.redis, 'job-1');
    expect(parsedOmitted).toEqual(withoutPartial);
    expect(parsedOmitted?.kind === 'repair' ? parsedOmitted.partial : null).toBeUndefined();

    const partialRedis = createStatefulRerollRedis({ [key]: JSON.stringify(withPartial) });
    const parsedPartial = await peekInflight(partialRedis.redis, 'job-1');
    expect(parsedPartial).toEqual(withPartial);
    expect(parsedPartial?.kind === 'repair' ? parsedPartial.partial : null).toBe(true);
  });

  it.each([
    ['repair record with empty chunks', { ...record, chunks: [] }],
    ['repair record with empty channelId', { ...record, channelId: '' }],
    ['repair record with empty personalityId', { ...record, personalityId: '' }],
    [
      'legacy record without kind and with empty chunks',
      {
        ...Object.fromEntries(Object.entries(record).filter(([k]) => k !== 'kind')),
        chunks: [],
      },
    ],
    ['unknown kind', { ...record, kind: 'other' }],
  ])('rejects an invalid record with %s', async (_name, invalid) => {
    const { redis } = createStatefulRerollRedis({ [key]: JSON.stringify(invalid) });

    await expect(peekInflight(redis, 'job-1')).resolves.toBeNull();
    await expect(claimInflight(redis, 'job-1', () => true)).resolves.toBeNull();
  });
});
