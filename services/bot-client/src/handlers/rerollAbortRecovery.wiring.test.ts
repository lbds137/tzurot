import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Client } from 'discord.js';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { RerollJobContext } from '../services/JobTracker.js';
import {
  acquireRerollGuard,
  rememberRerollJob,
  type RerollJobRecord,
} from '../services/character/rerollGuard.js';
import {
  REROLL_INFLIGHT_MIN_AGE_MS,
  buildAbortOnlyInflightRecord,
  writeInflight,
  type RerollInflightRecord,
} from '../services/character/rerollInflight.js';
import {
  RECOVERY_RETRY_DELAYS_MS,
  runRerollRecovery,
} from '../services/character/rerollRecovery.js';
import type { RerollPreflight } from '../services/character/rerollTurn.js';
import { createStatefulRerollRedis } from '../test/mocks/rerollRedis.mock.js';
import { handleRerollJobResult, handleUnknownRerollResult } from './rerollResultHandler.js';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  abort: vi.fn(),
  commit: vi.fn(),
  replySpecSafe: vi.fn(),
}));

vi.mock('../redis.js', () => ({ redis: {} }));
vi.mock('../utils/gatewayClients.js', () => ({
  clientsForUser: () => ({
    userClient: {
      checkRerollAssistantMessage: mocks.check,
      abortRerollAssistantMessage: mocks.abort,
      rerollAssistantMessage: mocks.commit,
    },
  }),
}));
vi.mock('../ux/render/reply.js', () => ({
  replySpecSafe: mocks.replySpecSafe,
}));

const ROUTE_KEY = '222222222222222222';
const INFLIGHT_KEY = 'reroll:inflight:job-1';
const JOB_KEY = 'reroll:job:job-1';
const LOCK_KEY = 'reroll:lock:row-1';

const preflight: RerollPreflight = {
  rowId: 'row-1',
  personalityId: 'pers-1',
  personaId: 'persona-1',
  ownerDiscordId: 'owner',
  incognito: false,
  content: 'old reply',
  discordMessageIds: [ROUTE_KEY],
  trigger: null,
  memoryPlan: { kind: 'remove', memoryIds: ['old-mem'], pendingIds: [] },
};

const jobRecord: RerollJobRecord = {
  rowId: 'row-1',
  attemptId: 'attempt-1',
  routeKey: ROUTE_KEY,
  actorId: 'clicker',
  keepMemoryIds: ['old-mem'],
};

function makeResult(): LLMGenerationResult {
  return {
    requestId: 'req-1',
    success: true,
    content: 'new reply',
    metadata: {
      modelUsed: 'model-B',
      rerollMemory: { memoryIds: ['new-mem'], pendingIds: ['new-pend'] },
    },
  } as unknown as LLMGenerationResult;
}

describe('reroll abort-only recovery wiring', () => {
  let channelsFetch: ReturnType<typeof vi.fn>;
  let usersFetch: ReturnType<typeof vi.fn>;
  let client: Client;
  let schedule: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    channelsFetch = vi.fn();
    usersFetch = vi.fn().mockResolvedValue({ id: 'clicker' });
    client = {
      users: { fetch: usersFetch },
      channels: { fetch: channelsFetch },
    } as unknown as Client;
    schedule = vi.fn();
    mocks.replySpecSafe.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('recheck 500 + abort 500 persists abort-only record, releases job/lock, and scheduled retry aborts and cleans up with 0 Discord fetches', async () => {
    const { redis, store } = createStatefulRerollRedis();
    await rememberRerollJob(redis, 'job-1', jobRecord);
    await acquireRerollGuard(redis, 'row-1', 'attempt-1');

    mocks.check.mockResolvedValue({ ok: false, status: 500, error: 'gateway down', kind: 'http' });
    mocks.abort.mockResolvedValue({ ok: false, status: 500, error: 'gateway down', kind: 'http' });

    const ctx = {
      kind: 'reroll',
      interaction: { user: { id: 'clicker' }, client },
      channel: { id: 'chan-1' },
      rowId: 'row-1',
      attemptId: 'attempt-1',
      preflight,
    } as unknown as RerollJobContext;

    await handleRerollJobResult('job-1', makeResult(), ctx, {
      redis,
      schedule: schedule as unknown as (fn: () => Promise<void>, delayMs: number) => void,
    });

    expect(store.has(INFLIGHT_KEY)).toBe(true);
    const stored = JSON.parse(store.get(INFLIGHT_KEY) as string) as RerollInflightRecord;
    expect(stored).toEqual({
      kind: 'abort-only',
      jobId: 'job-1',
      rowId: 'row-1',
      attemptId: 'attempt-1',
      bootId: expect.any(String),
      actorId: 'clicker',
      routeKey: ROUTE_KEY,
      keepMemoryIds: ['old-mem'],
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      createdAt: expect.any(Number),
      writtenAt: expect.any(Number),
    });
    expect('chunks' in stored).toBe(false);
    expect('channelId' in stored).toBe(false);
    expect('extraIds' in stored).toBe(false);
    expect(store.has(JOB_KEY)).toBe(false);
    expect(store.has(LOCK_KEY)).toBe(false);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), RECOVERY_RETRY_DELAYS_MS[0]);

    mocks.abort.mockResolvedValueOnce({
      ok: true,
      data: {
        committed: false,
        removedMemories: 1,
        oldRowLive: true,
        oldRowContentDigest: null,
      },
    });

    await (schedule.mock.calls[0][0] as () => Promise<void>)();

    expect(mocks.abort).toHaveBeenCalledTimes(2);
    expect(mocks.abort).toHaveBeenLastCalledWith(ROUTE_KEY, {
      rowId: 'row-1',
      attemptId: 'attempt-1',
      jobId: 'job-1',
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      keepMemoryIds: ['old-mem'],
    });
    expect(store.has(INFLIGHT_KEY)).toBe(false);
    expect(store.has(JOB_KEY)).toBe(false);
    expect(store.has(LOCK_KEY)).toBe(false);
    expect(channelsFetch).not.toHaveBeenCalled();
  });

  it('restart recovery claims an aged abort-only record from an older boot, aborts, drops it, and makes 0 Discord channel fetches', async () => {
    const { redis, store } = createStatefulRerollRedis();
    const record: RerollInflightRecord = {
      ...buildAbortOnlyInflightRecord({
        jobId: 'job-1',
        rowId: 'row-1',
        attemptId: 'attempt-1',
        actorId: 'clicker',
        routeKey: ROUTE_KEY,
        keepMemoryIds: ['old-mem'],
        newMemoryIds: ['new-mem'],
        newPendingIds: ['new-pend'],
      }),
      bootId: 'boot-older',
    };
    await writeInflight(redis, record);
    vi.advanceTimersByTime(REROLL_INFLIGHT_MIN_AGE_MS + 1_000);

    mocks.abort.mockResolvedValueOnce({
      ok: true,
      data: {
        committed: false,
        removedMemories: 1,
        oldRowLive: true,
        oldRowContentDigest: null,
      },
    });

    const stats = await runRerollRecovery({
      client,
      redis,
      schedule: schedule as unknown as (fn: () => Promise<void>, delayMs: number) => void,
      bootId: 'boot-newer',
    });

    expect(stats).toEqual({
      scanned: 1,
      claimed: 1,
      settled: 1,
      dropped: 0,
      retrying: 0,
    });
    expect(mocks.abort).toHaveBeenCalledWith(ROUTE_KEY, {
      rowId: 'row-1',
      attemptId: 'attempt-1',
      jobId: 'job-1',
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      keepMemoryIds: ['old-mem'],
    });
    expect(store.size).toBe(0);
    expect(channelsFetch).not.toHaveBeenCalled();
  });

  it('handleUnknownRerollResult with abort 500 persists abort-only record and scheduled retry aborts and drops it', async () => {
    const { redis, store } = createStatefulRerollRedis();
    await rememberRerollJob(redis, 'job-1', jobRecord);
    await acquireRerollGuard(redis, 'row-1', 'attempt-1');

    mocks.abort.mockResolvedValueOnce({
      ok: false,
      status: 500,
      error: 'gateway down',
      kind: 'http',
    });

    const handled = await handleUnknownRerollResult('job-1', makeResult(), client, {
      redis,
      schedule: schedule as unknown as (fn: () => Promise<void>, delayMs: number) => void,
    });

    expect(handled).toBe(true);
    expect(store.has(INFLIGHT_KEY)).toBe(true);
    expect(store.has(JOB_KEY)).toBe(false);
    expect(store.has(LOCK_KEY)).toBe(false);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), RECOVERY_RETRY_DELAYS_MS[0]);

    mocks.abort.mockResolvedValueOnce({
      ok: true,
      data: {
        committed: false,
        removedMemories: 1,
        oldRowLive: true,
        oldRowContentDigest: null,
      },
    });

    await (schedule.mock.calls[0][0] as () => Promise<void>)();

    expect(mocks.abort).toHaveBeenCalledTimes(2);
    expect(mocks.abort).toHaveBeenLastCalledWith(ROUTE_KEY, {
      rowId: 'row-1',
      attemptId: 'attempt-1',
      jobId: 'job-1',
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      keepMemoryIds: ['old-mem'],
    });
    expect(store.size).toBe(0);
    expect(channelsFetch).not.toHaveBeenCalled();
  });

  it('recheck 500 + abort 404 drops directly without persisting an abort-only record or scheduling recovery', async () => {
    const { redis, store } = createStatefulRerollRedis();
    await rememberRerollJob(redis, 'job-1', jobRecord);
    await acquireRerollGuard(redis, 'row-1', 'attempt-1');

    mocks.check.mockResolvedValue({ ok: false, status: 500, error: 'gateway down', kind: 'http' });
    mocks.abort.mockResolvedValue({ ok: false, status: 404, error: 'gone', kind: 'http' });

    const ctx = {
      kind: 'reroll',
      interaction: { user: { id: 'clicker' }, client },
      channel: { id: 'chan-1' },
      rowId: 'row-1',
      attemptId: 'attempt-1',
      preflight,
    } as unknown as RerollJobContext;

    await handleRerollJobResult('job-1', makeResult(), ctx, {
      redis,
      schedule: schedule as unknown as (fn: () => Promise<void>, delayMs: number) => void,
    });

    expect(store.has(INFLIGHT_KEY)).toBe(false);
    expect(store.has(JOB_KEY)).toBe(false);
    expect(store.has(LOCK_KEY)).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('handleUnknownRerollResult with abort 404 does not persist an abort-only record or schedule recovery', async () => {
    const { redis, store } = createStatefulRerollRedis();
    await rememberRerollJob(redis, 'job-1', jobRecord);
    await acquireRerollGuard(redis, 'row-1', 'attempt-1');

    mocks.abort.mockResolvedValueOnce({
      ok: false,
      status: 404,
      error: 'gone',
      kind: 'http',
    });

    const handled = await handleUnknownRerollResult('job-1', makeResult(), client, {
      redis,
      schedule: schedule as unknown as (fn: () => Promise<void>, delayMs: number) => void,
    });

    expect(handled).toBe(true);
    expect(store.has(INFLIGHT_KEY)).toBe(false);
    expect(store.has(JOB_KEY)).toBe(false);
    expect(store.has(LOCK_KEY)).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });
});
