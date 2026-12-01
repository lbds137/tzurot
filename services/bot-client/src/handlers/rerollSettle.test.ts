import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client } from 'discord.js';
import type { Redis } from 'ioredis';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { RerollPreflight } from '../services/character/rerollTurn.js';
import type { RerollJobContext } from '../services/JobTracker.js';
import { REROLL_BOOT_ID, buildInflightRecord } from '../services/character/rerollInflight.js';
import { createStatefulRerollRedis } from '../test/mocks/rerollRedis.mock.js';
import {
  buildRecoveryDeps,
  createTrackedAbortHelpers,
  handOffAbortOnly,
  plannedMemoryIds,
  settleFailedCommit,
  settleThrown,
  settleUnknownRerollJob,
} from './rerollSettle.js';

const mocks = vi.hoisted(() => ({
  writeInflightIfAbsent: vi.fn(),
  handOffToRecovery: vi.fn(),
  replySpecSafe: vi.fn(),
  abortRerollAssistantMessage: vi.fn(),
}));

vi.mock('../services/character/rerollInflight.js', async () => {
  const actual = await vi.importActual<typeof import('../services/character/rerollInflight.js')>(
    '../services/character/rerollInflight.js'
  );
  return {
    ...actual,
    writeInflightIfAbsent: mocks.writeInflightIfAbsent,
  };
});
vi.mock('../services/character/rerollRecovery.js', () => ({
  handOffToRecovery: mocks.handOffToRecovery,
}));
vi.mock('../utils/gatewayClients.js', () => ({
  clientsForUser: () => ({
    userClient: {
      abortRerollAssistantMessage: mocks.abortRerollAssistantMessage,
    },
  }),
}));
vi.mock('../ux/render/reply.js', () => ({
  replySpecSafe: mocks.replySpecSafe,
}));

const client = {} as Client;
const redis = {} as Redis;
const interaction = {} as RerollJobContext['interaction'];

describe('buildRecoveryDeps', () => {
  it('omits schedule when undefined and includes it when defined', () => {
    const withoutSchedule = buildRecoveryDeps(client, redis);
    expect(withoutSchedule).toEqual({ client, redis });
    expect('schedule' in withoutSchedule).toBe(false);

    const schedule = vi.fn();
    expect(buildRecoveryDeps(client, redis, schedule)).toEqual({ client, redis, schedule });
  });
});

describe('handOffAbortOnly', () => {
  const record = {
    jobId: 'job-1',
    rowId: 'row-1',
    attemptId: 'attempt-1',
    actorId: 'clicker',
    routeKey: '222',
    keepMemoryIds: ['old-mem'],
    newMemoryIds: ['new-mem'],
    newPendingIds: ['new-pend'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeInflightIfAbsent.mockResolvedValue(true);
  });

  it('writes an abort-only record with writeInflightIfAbsent and hands off to recovery when stored', async () => {
    await handOffAbortOnly({ redis, client, record });

    expect(mocks.writeInflightIfAbsent).toHaveBeenCalledWith(redis, {
      ...record,
      kind: 'abort-only',
      bootId: REROLL_BOOT_ID,
      createdAt: expect.any(Number),
      writtenAt: expect.any(Number),
    });
    expect(mocks.handOffToRecovery).toHaveBeenCalledWith({ client, redis }, 'job-1');
  });

  it('forwards an injected schedule to handOffToRecovery', async () => {
    const schedule = vi.fn();

    await handOffAbortOnly({ redis, client, schedule, record });

    expect(mocks.handOffToRecovery).toHaveBeenCalledWith({ client, redis, schedule }, 'job-1');
  });

  it('does not hand off to recovery when writeInflightIfAbsent returns false', async () => {
    mocks.writeInflightIfAbsent.mockResolvedValue(false);

    await handOffAbortOnly({ redis, client, record });

    expect(mocks.handOffToRecovery).not.toHaveBeenCalled();
  });

  it('leaves an existing record at the key unchanged and schedules no recovery handoff', async () => {
    const { writeInflightIfAbsent: realWriteInflightIfAbsent } = await vi.importActual<
      typeof import('../services/character/rerollInflight.js')
    >('../services/character/rerollInflight.js');
    mocks.writeInflightIfAbsent.mockImplementationOnce(realWriteInflightIfAbsent);

    const existing = buildInflightRecord({
      ...record,
      channelId: 'chan-1',
      personalityId: 'pers-1',
      rowContent: 'OLD REPLY',
      liveChunks: [{ id: '222', content: 'old chunk 1' }],
      newChunkCount: 1,
    });
    const existingRaw = JSON.stringify(existing);
    const stateful = createStatefulRerollRedis({
      'reroll:inflight:job-1': existingRaw,
    });

    await handOffAbortOnly({ redis: stateful.redis, client, record });

    expect(stateful.store.get('reroll:inflight:job-1')).toBe(existingRaw);
    expect(mocks.handOffToRecovery).not.toHaveBeenCalled();
  });
});

describe('settleFailedCommit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replySpecSafe.mockResolvedValue(undefined);
  });

  it('returns true without replying when an ambiguous commit settles as committed', async () => {
    const keep = vi.fn();
    const restore = vi.fn();
    const dropRecord = vi.fn();

    const landed = await settleFailedCommit({
      status: 503,
      abort: vi.fn().mockResolvedValue('committed'),
      restore,
      dropRecord,
      keep,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(mocks.replySpecSafe).not.toHaveBeenCalled();
  });

  it('keeps the record and replies saveFailedMessage when abort answers unknown', async () => {
    const keep = vi.fn();

    const landed = await settleFailedCommit({
      status: 503,
      abort: vi.fn().mockResolvedValue('unknown'),
      restore: vi.fn(),
      dropRecord: vi.fn(),
      keep,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(keep).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('save failed');
  });

  it('defers record deletion across the owed abort on a definite refusal', async () => {
    const restore = vi.fn().mockResolvedValue(true);
    const dropRecord = vi.fn().mockResolvedValue(undefined);
    const keep = vi.fn();

    const landed = await settleFailedCommit({
      status: 409,
      abort: vi.fn().mockResolvedValue('aborted'),
      restore,
      dropRecord,
      keep,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(restore).toHaveBeenCalledWith(true);
    expect(dropRecord).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('restored');
  });

  it('keeps the record when the abort after a definite-refusal restore answers unknown', async () => {
    const keep = vi.fn();
    const dropRecord = vi.fn();

    await settleFailedCommit({
      status: 409,
      abort: vi.fn().mockResolvedValue('unknown'),
      restore: vi.fn().mockResolvedValue(true),
      dropRecord,
      keep,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(keep).toHaveBeenCalledTimes(1);
    expect(dropRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['ambiguous commit unknown abort', 503],
    ['definite refusal owed-abort unknown', 409],
  ])('awaits an async keep callback before replying (%s)', async (_label, status) => {
    let releaseKeep: () => void = () => undefined;
    const keep = vi.fn(
      () =>
        new Promise<void>(resolve => {
          releaseKeep = resolve;
        })
    );

    const run = settleFailedCommit({
      status,
      abort: vi.fn().mockResolvedValue('unknown'),
      restore: vi.fn().mockResolvedValue(true),
      dropRecord: vi.fn(),
      keep,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    await vi.waitFor(() => expect(keep).toHaveBeenCalledTimes(1));
    expect(mocks.replySpecSafe).not.toHaveBeenCalled();

    releaseKeep();
    await run;

    expect(mocks.replySpecSafe).toHaveBeenCalledTimes(1);
  });
});

describe('settleThrown', () => {
  it('calls onPreInflightUnknown only when pending is null, inflightWritten is false, and outcome is unknown', async () => {
    const onPreInflightUnknown = vi.fn().mockResolvedValue(undefined);

    await settleThrown({
      outcome: 'unknown',
      pending: null,
      inflightWritten: false,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).toHaveBeenCalledTimes(1);

    onPreInflightUnknown.mockClear();
    await settleThrown({
      outcome: 'unknown',
      pending: null,
      inflightWritten: true,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).not.toHaveBeenCalled();

    await settleThrown({
      outcome: 'aborted',
      pending: null,
      inflightWritten: false,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).not.toHaveBeenCalled();
  });

  it.each([
    ['aborted', 'restore'],
    ['committed', 'finish'],
    ['unknown', 'keep'],
  ] as const)('when pending is present and outcome is %s, runs %s', async (outcome, expected) => {
    const pending = {
      restore: vi.fn().mockResolvedValue(true),
      finish: vi.fn().mockResolvedValue(undefined),
      keep: vi.fn(),
    };
    const onPreInflightUnknown = vi.fn().mockResolvedValue(undefined);

    await settleThrown({
      outcome,
      pending,
      inflightWritten: true,
      onPreInflightUnknown,
    });

    expect(pending[expected]).toHaveBeenCalledTimes(1);
    expect(onPreInflightUnknown).not.toHaveBeenCalled();
  });

  it('awaits an async pending.keep callback before resolving', async () => {
    let releaseKeep: () => void = () => undefined;
    const pending = {
      restore: vi.fn().mockResolvedValue(true),
      finish: vi.fn().mockResolvedValue(undefined),
      keep: vi.fn(
        () =>
          new Promise<void>(resolve => {
            releaseKeep = resolve;
          })
      ),
    };
    let done = false;

    const run = settleThrown({
      outcome: 'unknown',
      pending,
      inflightWritten: false,
      onPreInflightUnknown: vi.fn().mockResolvedValue(undefined),
    }).then(() => {
      done = true;
    });

    await vi.waitFor(() => expect(pending.keep).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(done).toBe(false);

    releaseKeep();
    await run;

    expect(done).toBe(true);
  });
});

describe('plannedMemoryIds', () => {
  it('returns memoryIds for remove plans and empty array otherwise', () => {
    expect(
      plannedMemoryIds({
        memoryPlan: { kind: 'remove', memoryIds: ['m1'], pendingIds: [] },
      } as unknown as RerollPreflight)
    ).toEqual(['m1']);
    expect(
      plannedMemoryIds({
        memoryPlan: { kind: 'blocked', reason: 'locked' },
      } as unknown as RerollPreflight)
    ).toEqual([]);
  });
});

describe('createTrackedAbortHelpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeInflightIfAbsent.mockResolvedValue(true);
    mocks.abortRerollAssistantMessage.mockResolvedValue({
      ok: true,
      data: { removedMemories: 1, committed: false },
    });
  });

  it('binds abort and abort-only handoff to the tracked context and reported memories', async () => {
    const ctx = {
      kind: 'reroll',
      interaction: { user: { id: 'clicker' }, client },
      channel: { id: 'chan-1' },
      rowId: 'row-1',
      attemptId: 'attempt-1',
      preflight: {
        discordMessageIds: ['222'],
        memoryPlan: { kind: 'remove', memoryIds: ['old-mem'], pendingIds: [] },
      },
    } as unknown as RerollJobContext;
    const result = {
      metadata: { rerollMemory: { memoryIds: ['new-mem'], pendingIds: ['new-pend'] } },
    } as unknown as LLMGenerationResult;

    const helpers = createTrackedAbortHelpers({
      jobId: 'job-1',
      ctx,
      result,
      userClient: { abortRerollAssistantMessage: mocks.abortRerollAssistantMessage } as never,
      deps: { redis },
    });

    expect(helpers.hasReportedMemory).toBe(true);
    await expect(helpers.abort()).resolves.toBe('aborted');
    expect(mocks.abortRerollAssistantMessage).toHaveBeenCalledWith('222', {
      rowId: 'row-1',
      attemptId: 'attempt-1',
      jobId: 'job-1',
      newMemoryIds: ['new-mem'],
      newPendingIds: ['new-pend'],
      keepMemoryIds: ['old-mem'],
    });

    await helpers.persistAbortOnly();
    expect(mocks.writeInflightIfAbsent).toHaveBeenCalledTimes(1);
    expect(mocks.handOffToRecovery).toHaveBeenCalledWith({ client, redis }, 'job-1');

    vi.clearAllMocks();
    mocks.writeInflightIfAbsent.mockResolvedValue(true);
    mocks.abortRerollAssistantMessage.mockResolvedValue({
      ok: false,
      status: 500,
      error: 'x',
      kind: 'http',
    });
    await helpers.abortAndReply('failed');
    expect(mocks.writeInflightIfAbsent).toHaveBeenCalledTimes(1);
    expect(mocks.handOffToRecovery).toHaveBeenCalledWith({ client, redis }, 'job-1');
    expect(mocks.replySpecSafe).toHaveBeenCalledTimes(1);
  });
});

describe('settleUnknownRerollJob', () => {
  const jobRecord = {
    rowId: 'row-1',
    attemptId: 'attempt-1',
    routeKey: '222',
    actorId: 'clicker',
    keepMemoryIds: ['old-mem'],
  };
  const result = {
    metadata: { rerollMemory: { memoryIds: ['new-mem'], pendingIds: ['new-pend'] } },
  } as unknown as LLMGenerationResult;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeInflightIfAbsent.mockResolvedValue(true);
    mocks.abortRerollAssistantMessage.mockResolvedValue({
      ok: true,
      data: { removedMemories: 1, committed: false },
    });
  });

  it('aborts without writing inflight when actor fetch and abort succeed', async () => {
    const unknownClient = {
      users: { fetch: vi.fn().mockResolvedValue({ id: 'clicker' }) },
    } as unknown as Client;

    await settleUnknownRerollJob({
      jobId: 'job-1',
      record: jobRecord,
      result,
      client: unknownClient,
      redis,
    });

    expect(mocks.abortRerollAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.writeInflightIfAbsent).not.toHaveBeenCalled();
    expect(mocks.handOffToRecovery).not.toHaveBeenCalled();
  });

  it('persists abort-only record and hands off when actor fetch fails or abort returns 500', async () => {
    const failingClient = {
      users: { fetch: vi.fn().mockRejectedValue(new Error('down')) },
    } as unknown as Client;

    await settleUnknownRerollJob({
      jobId: 'job-1',
      record: jobRecord,
      result,
      client: failingClient,
      redis,
    });

    expect(mocks.abortRerollAssistantMessage).not.toHaveBeenCalled();
    expect(mocks.writeInflightIfAbsent).toHaveBeenCalledTimes(1);
    expect(mocks.handOffToRecovery).toHaveBeenCalledWith({ client: failingClient, redis }, 'job-1');

    vi.clearAllMocks();
    mocks.writeInflightIfAbsent.mockResolvedValue(true);
    mocks.abortRerollAssistantMessage.mockResolvedValue({
      ok: false,
      status: 500,
      error: 'x',
      kind: 'http',
    });
    const okClient = {
      users: { fetch: vi.fn().mockResolvedValue({ id: 'clicker' }) },
    } as unknown as Client;

    await settleUnknownRerollJob({
      jobId: 'job-1',
      record: jobRecord,
      result,
      client: okClient,
      redis,
    });

    expect(mocks.writeInflightIfAbsent).toHaveBeenCalledTimes(1);
    expect(mocks.handOffToRecovery).toHaveBeenCalledWith({ client: okClient, redis }, 'job-1');
  });
});
