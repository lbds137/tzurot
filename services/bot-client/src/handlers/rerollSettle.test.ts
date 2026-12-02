import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client } from 'discord.js';
import type { Redis } from 'ioredis';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { AbortDetail } from '../services/character/rerollAbort.js';
import type { RerollPreflight } from '../services/character/rerollTurn.js';
import type { RerollJobContext } from '../services/JobTracker.js';
import { REROLL_BOOT_ID, buildInflightRecord } from '../services/character/rerollInflight.js';
import { createStatefulRerollRedis } from '../test/mocks/rerollRedis.mock.js';
import type { BegunEdit, EditTarget } from '../utils/editResponse/discordEdit.js';
import {
  buildAppliedEditSettlement,
  buildRecoveryDeps,
  createTrackedAbortHelpers,
  downgradeAndHandOff,
  handOffAbortOnly,
  plannedMemoryIds,
  settleFailedCommit,
  settleThrown,
  settleUnknownRerollJob,
} from './rerollSettle.js';

const mocks = vi.hoisted(() => ({
  writeInflight: vi.fn(),
  writeInflightIfAbsent: vi.fn(),
  deleteInflight: vi.fn(),
  handOffToRecovery: vi.fn(),
  replySpecSafe: vi.fn(),
  abortRerollAssistantMessage: vi.fn(),
  finishEditedChunks: vi.fn(),
  restoreEditedChunks: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../services/character/rerollInflight.js', async () => {
  const actual = await vi.importActual<typeof import('../services/character/rerollInflight.js')>(
    '../services/character/rerollInflight.js'
  );
  return {
    ...actual,
    writeInflight: mocks.writeInflight,
    writeInflightIfAbsent: mocks.writeInflightIfAbsent,
    deleteInflight: mocks.deleteInflight,
  };
});
vi.mock('../services/character/rerollRecovery.js', () => ({
  handOffToRecovery: mocks.handOffToRecovery,
}));
vi.mock('../utils/editResponse/discordEdit.js', () => ({
  finishEditedChunks: mocks.finishEditedChunks,
  restoreEditedChunks: mocks.restoreEditedChunks,
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mocks.warn,
      error: vi.fn(),
    }),
  };
});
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
  const abortedDetail: AbortDetail = {
    kind: 'aborted',
    oldRowLive: true,
    oldRowContentDigest: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replySpecSafe.mockResolvedValue(undefined);
  });

  it('returns true without replying when an ambiguous commit settles as committed', async () => {
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();
    const restore = vi.fn();
    const dropRecord = vi.fn();

    const landed = await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: [],
      status: 503,
      abort: vi.fn().mockResolvedValue({ kind: 'committed' } satisfies AbortDetail),
      restore,
      dropRecord,
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(mocks.replySpecSafe).not.toHaveBeenCalled();
  });

  it('keeps the record and replies saveFailedMessage when abort answers unknown', async () => {
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();

    const landed = await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: [],
      status: 503,
      abort: vi.fn().mockResolvedValue({ kind: 'unknown' } satisfies AbortDetail),
      restore: vi.fn(),
      dropRecord: vi.fn(),
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(keep).toHaveBeenCalledTimes(1);
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('save failed');
  });

  it('drops the record directly and warns with extraIds on ambiguous commit + refused 404 abort', async () => {
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();
    const restore = vi.fn();
    const dropRecord = vi.fn().mockResolvedValue(undefined);

    const landed = await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: ['extra-1'],
      status: 503,
      abort: vi.fn().mockResolvedValue({ kind: 'refused', status: 404 } satisfies AbortDetail),
      restore,
      dropRecord,
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(restore).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(dropRecord).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1', status: 404, extraIds: ['extra-1'] },
      'Reroll dropped a record: the gateway refuses its abort for good; extra messages left untouched'
    );
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('save failed');
  });

  it('defers record deletion across the owed abort on a definite refusal', async () => {
    const restore = vi.fn().mockResolvedValue(true);
    const dropRecord = vi.fn().mockResolvedValue(undefined);
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();

    const landed = await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: [],
      status: 409,
      abort: vi.fn().mockResolvedValue(abortedDetail),
      restore,
      dropRecord,
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(restore).toHaveBeenCalledWith(true);
    expect(dropRecord).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('restored');
  });

  it('drops the record and logs empty extraIds on definite refusal + restored + refused 404 abort', async () => {
    const restore = vi.fn().mockResolvedValue(true);
    const dropRecord = vi.fn().mockResolvedValue(undefined);
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();

    const landed = await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: ['extra-1'],
      status: 409,
      abort: vi.fn().mockResolvedValue({ kind: 'refused', status: 404 } satisfies AbortDetail),
      restore,
      dropRecord,
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(restore).toHaveBeenCalledWith(true);
    expect(dropRecord).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1', status: 404, extraIds: [] },
      'Reroll dropped a record: the gateway refuses its abort for good; extra messages left untouched'
    );
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('restored');
  });

  it('drops the record and logs extraIds on definite refusal + restore failed + refused 404 abort', async () => {
    const restore = vi.fn().mockResolvedValue(false);
    const dropRecord = vi.fn().mockResolvedValue(undefined);
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();

    const landed = await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: ['extra-1'],
      status: 409,
      abort: vi.fn().mockResolvedValue({ kind: 'refused', status: 404 } satisfies AbortDetail),
      restore,
      dropRecord,
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(landed).toBe(false);
    expect(restore).toHaveBeenCalledWith(true);
    expect(dropRecord).toHaveBeenCalledTimes(1);
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1', status: 404, extraIds: ['extra-1'] },
      'Reroll dropped a record: the gateway refuses its abort for good; extra messages left untouched'
    );
    expect(JSON.stringify(mocks.replySpecSafe.mock.calls[0][1])).toContain('save failed');
  });

  it('calls keepAbortOnly (not keep) when the abort after a definite-refusal restore answers unknown', async () => {
    const keep = vi.fn();
    const keepAbortOnly = vi.fn();
    const dropRecord = vi.fn();

    await settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: [],
      status: 409,
      abort: vi.fn().mockResolvedValue({ kind: 'unknown' } satisfies AbortDetail),
      restore: vi.fn().mockResolvedValue(true),
      dropRecord,
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    expect(keepAbortOnly).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
    expect(dropRecord).not.toHaveBeenCalled();
  });

  it('awaits an async keep callback before replying on an ambiguous commit unknown abort', async () => {
    let releaseKeep: () => void = () => undefined;
    const keep = vi.fn(
      () =>
        new Promise<void>(resolve => {
          releaseKeep = resolve;
        })
    );
    const keepAbortOnly = vi.fn();

    const run = settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: [],
      status: 503,
      abort: vi.fn().mockResolvedValue({ kind: 'unknown' } satisfies AbortDetail),
      restore: vi.fn().mockResolvedValue(true),
      dropRecord: vi.fn(),
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    await vi.waitFor(() => expect(keep).toHaveBeenCalledTimes(1));
    expect(keepAbortOnly).not.toHaveBeenCalled();
    expect(mocks.replySpecSafe).not.toHaveBeenCalled();

    releaseKeep();
    await run;

    expect(mocks.replySpecSafe).toHaveBeenCalledTimes(1);
  });

  it('awaits an async keepAbortOnly callback before replying on a definite refusal owed-abort unknown', async () => {
    let releaseKeepAbortOnly: () => void = () => undefined;
    const keep = vi.fn();
    const keepAbortOnly = vi.fn(
      () =>
        new Promise<void>(resolve => {
          releaseKeepAbortOnly = resolve;
        })
    );

    const run = settleFailedCommit({
      jobId: 'job-1',
      rowId: 'row-1',
      extraIds: [],
      status: 409,
      abort: vi.fn().mockResolvedValue({ kind: 'unknown' } satisfies AbortDetail),
      restore: vi.fn().mockResolvedValue(true),
      dropRecord: vi.fn(),
      keep,
      keepAbortOnly,
      interaction,
      saveFailedMessage: 'save failed',
      restoredMessage: 'restored',
    });

    await vi.waitFor(() => expect(keepAbortOnly).toHaveBeenCalledTimes(1));
    expect(keep).not.toHaveBeenCalled();
    expect(mocks.replySpecSafe).not.toHaveBeenCalled();

    releaseKeepAbortOnly();
    await run;

    expect(mocks.replySpecSafe).toHaveBeenCalledTimes(1);
  });
});

describe('buildAppliedEditSettlement', () => {
  const target = { kind: 'dm', channel: { send: vi.fn() }, personalityId: 'pers-1' } as EditTarget;
  const applied = {
    ok: true,
    messageIds: ['222'],
    partial: false,
    edited: [],
    extras: [],
    surplus: [],
    attachmentsCleared: false,
  } as BegunEdit;

  function makeInflight() {
    return buildInflightRecord({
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
      liveChunks: [{ id: '222', content: 'old chunk 1' }],
      newChunkCount: 1,
      hadVoice: true,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeInflight.mockResolvedValue(true);
    mocks.deleteInflight.mockResolvedValue(true);
    mocks.finishEditedChunks.mockResolvedValue({ ok: true, survivorIds: [] });
    mocks.restoreEditedChunks.mockResolvedValue(true);
  });

  it('restore failure with stored: false retries full repair write, flips stored, notifies onInflightWritten, and hands off', async () => {
    mocks.restoreEditedChunks.mockResolvedValue(false);
    const inflight = makeInflight();
    const onInflightWritten = vi.fn();
    const handOff = vi.fn();
    const persistAbortOnly = vi.fn().mockResolvedValue(undefined);
    const settlement = buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: false,
      onInflightWritten,
      handOff,
      persistAbortOnly,
    });

    await expect(settlement.restore()).resolves.toBe(false);

    expect(mocks.writeInflight).toHaveBeenCalledWith(redis, inflight);
    expect(onInflightWritten).toHaveBeenCalledTimes(1);
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(persistAbortOnly).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();

    // Since stored flipped to true, dropRecord now deletes the stored record.
    await settlement.dropRecord();
    expect(mocks.deleteInflight).toHaveBeenCalledWith(redis, 'job-1');
  });

  it('restore failure with stored: false logs a warning and falls back to persistAbortOnly when retry write fails', async () => {
    mocks.restoreEditedChunks.mockResolvedValue(false);
    mocks.writeInflight.mockResolvedValue(false);
    const inflight = makeInflight();
    const onInflightWritten = vi.fn();
    const handOff = vi.fn();
    const persistAbortOnly = vi.fn().mockResolvedValue(undefined);
    const settlement = buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: false,
      onInflightWritten,
      handOff,
      persistAbortOnly,
    });

    await expect(settlement.restore()).resolves.toBe(false);

    expect(mocks.writeInflight).toHaveBeenCalledWith(redis, inflight);
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1' },
      'Could not persist reroll repair record; falling back to abort-only recovery (Discord messages may diverge from history)'
    );
    expect(persistAbortOnly).toHaveBeenCalledTimes(1);
    expect(onInflightWritten).not.toHaveBeenCalled();
    expect(handOff).not.toHaveBeenCalled();
  });

  it('dropRecord deletes inflight only when stored is true', async () => {
    const inflight = makeInflight();
    const notStored = buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: false,
      onInflightWritten: vi.fn(),
      handOff: vi.fn(),
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    });
    await notStored.dropRecord();
    expect(mocks.deleteInflight).not.toHaveBeenCalled();

    const wasStored = buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: true,
      onInflightWritten: vi.fn(),
      handOff: vi.fn(),
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    });
    await wasStored.dropRecord();
    expect(mocks.deleteInflight).toHaveBeenCalledWith(redis, 'job-1');
  });

  it('keepAbortOnly overwrites a stored repair record with abort-only (preserving createdAt) and calls handOff', async () => {
    const inflight = makeInflight();
    const handOff = vi.fn();
    const persistAbortOnly = vi.fn().mockResolvedValue(undefined);
    const settlement = buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: true,
      onInflightWritten: vi.fn(),
      handOff,
      persistAbortOnly,
    });

    await settlement.keepAbortOnly();

    expect(mocks.writeInflight).toHaveBeenCalledWith(redis, {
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
      createdAt: inflight.createdAt,
      writtenAt: expect.any(Number),
    });
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(persistAbortOnly).not.toHaveBeenCalled();
  });

  it('keepAbortOnly still hands off if the downgrade overwrite returns false, and calls persistAbortOnly when stored is false', async () => {
    mocks.writeInflight.mockResolvedValue(false);
    const inflight = makeInflight();
    const handOffStored = vi.fn();
    const persistStored = vi.fn().mockResolvedValue(undefined);
    await buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: true,
      onInflightWritten: vi.fn(),
      handOff: handOffStored,
      persistAbortOnly: persistStored,
    }).keepAbortOnly();
    expect(handOffStored).toHaveBeenCalledTimes(1);
    expect(persistStored).not.toHaveBeenCalled();

    mocks.writeInflight.mockClear();
    const handOffUnstored = vi.fn();
    const persistUnstored = vi.fn().mockResolvedValue(undefined);
    await buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: false,
      onInflightWritten: vi.fn(),
      handOff: handOffUnstored,
      persistAbortOnly: persistUnstored,
    }).keepAbortOnly();
    expect(mocks.writeInflight).not.toHaveBeenCalled();
    expect(handOffUnstored).not.toHaveBeenCalled();
    expect(persistUnstored).toHaveBeenCalledTimes(1);
  });

  it('finish deletes inflight when stored, skips delete when unstored, and warns with survivorIds when finishEditedChunks is not ok', async () => {
    const inflight = makeInflight();
    mocks.finishEditedChunks.mockResolvedValueOnce({ ok: false, survivorIds: ['333'] });
    await buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: true,
      onInflightWritten: vi.fn(),
      handOff: vi.fn(),
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    }).finish();

    expect(mocks.finishEditedChunks).toHaveBeenCalledWith(target, applied);
    expect(mocks.deleteInflight).toHaveBeenCalledWith(redis, 'job-1');
    expect(mocks.warn).toHaveBeenCalledWith(
      { rowId: 'row-1', survivorIds: ['333'] },
      'Reroll left chunks behind after the commit (surplus delete or attachment clear failed)'
    );

    vi.clearAllMocks();
    mocks.finishEditedChunks.mockResolvedValueOnce({ ok: true, survivorIds: [] });
    await buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: false,
      onInflightWritten: vi.fn(),
      handOff: vi.fn(),
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    }).finish();

    expect(mocks.deleteInflight).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('finish downgrades to abort-only without warning or handOff when deleteInflight returns false and downgrade succeeds', async () => {
    const inflight = makeInflight();
    const handOff = vi.fn();
    mocks.deleteInflight.mockResolvedValue(false);

    await buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: true,
      onInflightWritten: vi.fn(),
      handOff,
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    }).finish();

    expect(mocks.deleteInflight).toHaveBeenCalledWith(redis, 'job-1');
    expect(mocks.writeInflight).toHaveBeenCalledWith(redis, {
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
      createdAt: inflight.createdAt,
      writtenAt: expect.any(Number),
    });
    expect(handOff).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('finish warns with ids when both deleteInflight and the abort-only downgrade return false', async () => {
    const inflight = makeInflight();
    const handOff = vi.fn();
    mocks.deleteInflight.mockResolvedValue(false);
    mocks.writeInflight.mockResolvedValue(false);

    await buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied,
      inflight,
      stored: true,
      onInflightWritten: vi.fn(),
      handOff,
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    }).finish();

    expect(mocks.deleteInflight).toHaveBeenCalledWith(redis, 'job-1');
    expect(mocks.writeInflight).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1' },
      'Could not delete or downgrade reroll repair record after finish; next-boot recovery may re-run finish and TTS'
    );
    expect(handOff).not.toHaveBeenCalled();
  });

  it('exposes extraIds mapped from applied.extras', () => {
    const settlement = buildAppliedEditSettlement({
      jobId: 'job-1',
      rowId: 'row-1',
      redis,
      target,
      applied: {
        ...applied,
        extras: [{ id: 'x1' }, { id: 'x2' }] as unknown as BegunEdit['extras'],
      },
      inflight: makeInflight(),
      stored: true,
      onInflightWritten: vi.fn(),
      handOff: vi.fn(),
      persistAbortOnly: vi.fn().mockResolvedValue(undefined),
    });

    expect(settlement.extraIds).toEqual(['x1', 'x2']);
  });
});

describe('downgradeAndHandOff', () => {
  function makeInflight() {
    return buildInflightRecord({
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
      liveChunks: [{ id: '222', content: 'old chunk 1' }],
      newChunkCount: 1,
      hadVoice: true,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeInflight.mockResolvedValue(true);
  });

  it('writes an abort-only record preserving createdAt and hands off without warning when writeInflight returns true', async () => {
    const inflight = makeInflight();
    const handOff = vi.fn();

    await downgradeAndHandOff(redis, inflight, handOff);

    expect(mocks.writeInflight).toHaveBeenCalledWith(redis, {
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
      createdAt: inflight.createdAt,
      writtenAt: expect.any(Number),
    });
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('warns with jobId and rowId and still hands off when writeInflight returns false', async () => {
    const inflight = makeInflight();
    const handOff = vi.fn();
    mocks.writeInflight.mockResolvedValue(false);

    await downgradeAndHandOff(redis, inflight, handOff);

    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1' },
      'Could not downgrade reroll repair record to abort-only; leaving repair record for recovery'
    );
    expect(handOff).toHaveBeenCalledTimes(1);
  });
});

describe('settleThrown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls onPreInflightUnknown only when pending is null, inflightWritten is false, and detail is unknown', async () => {
    const onPreInflightUnknown = vi.fn().mockResolvedValue(undefined);

    await settleThrown({
      jobId: 'job-1',
      rowId: 'row-1',
      detail: { kind: 'unknown' },
      pending: null,
      inflightWritten: false,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).toHaveBeenCalledTimes(1);

    onPreInflightUnknown.mockClear();
    await settleThrown({
      jobId: 'job-1',
      rowId: 'row-1',
      detail: { kind: 'unknown' },
      pending: null,
      inflightWritten: true,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).not.toHaveBeenCalled();

    await settleThrown({
      jobId: 'job-1',
      rowId: 'row-1',
      detail: { kind: 'aborted', oldRowLive: true, oldRowContentDigest: null },
      pending: null,
      inflightWritten: false,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).not.toHaveBeenCalled();

    await settleThrown({
      jobId: 'job-1',
      rowId: 'row-1',
      detail: { kind: 'refused', status: 404 },
      pending: null,
      inflightWritten: false,
      onPreInflightUnknown,
    });
    expect(onPreInflightUnknown).not.toHaveBeenCalled();
  });

  it.each([
    ['aborted', { kind: 'aborted', oldRowLive: true, oldRowContentDigest: null }, 'restore'],
    ['committed', { kind: 'committed' }, 'finish'],
    ['unknown', { kind: 'unknown' }, 'keep'],
  ] as [string, AbortDetail, 'restore' | 'finish' | 'keep'][])(
    'when pending is present and detail is %s, runs %s',
    async (_label, detail, expected) => {
      const pending = {
        restore: vi.fn().mockResolvedValue(true),
        dropRecord: vi.fn().mockResolvedValue(undefined),
        finish: vi.fn().mockResolvedValue(undefined),
        keep: vi.fn(),
        extraIds: [],
      };
      const onPreInflightUnknown = vi.fn().mockResolvedValue(undefined);

      await settleThrown({
        jobId: 'job-1',
        rowId: 'row-1',
        detail,
        pending,
        inflightWritten: true,
        onPreInflightUnknown,
      });

      expect(pending[expected]).toHaveBeenCalledTimes(1);
      expect(pending.dropRecord).not.toHaveBeenCalled();
      expect(onPreInflightUnknown).not.toHaveBeenCalled();
    }
  );

  it('when pending is present and detail is refused 404, warns with extraIds and drops record directly', async () => {
    const pending = {
      restore: vi.fn().mockResolvedValue(true),
      dropRecord: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
      keep: vi.fn(),
      extraIds: ['extra-1'],
    };
    const onPreInflightUnknown = vi.fn().mockResolvedValue(undefined);

    await settleThrown({
      jobId: 'job-1',
      rowId: 'row-1',
      detail: { kind: 'refused', status: 404 },
      pending,
      inflightWritten: true,
      onPreInflightUnknown,
    });

    expect(pending.dropRecord).toHaveBeenCalledTimes(1);
    expect(pending.restore).not.toHaveBeenCalled();
    expect(pending.finish).not.toHaveBeenCalled();
    expect(pending.keep).not.toHaveBeenCalled();
    expect(onPreInflightUnknown).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1', status: 404, extraIds: ['extra-1'] },
      'Reroll dropped a record: the gateway refuses its abort for good; extra messages left untouched'
    );
  });

  it('awaits an async pending.keep callback before resolving', async () => {
    let releaseKeep: () => void = () => undefined;
    const pending = {
      restore: vi.fn().mockResolvedValue(true),
      dropRecord: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
      keep: vi.fn(
        () =>
          new Promise<void>(resolve => {
            releaseKeep = resolve;
          })
      ),
      extraIds: [],
    };
    let done = false;

    const run = settleThrown({
      jobId: 'job-1',
      rowId: 'row-1',
      detail: { kind: 'unknown' },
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
      data: { removedMemories: 1, committed: false, oldRowLive: true, oldRowContentDigest: null },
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
    await expect(helpers.abort()).resolves.toEqual({
      kind: 'aborted',
      oldRowLive: true,
      oldRowContentDigest: null,
    });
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

  it('abortAndReply drops directly and logs warning without handing off to recovery when abort returns 404', async () => {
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
    mocks.abortRerollAssistantMessage.mockResolvedValue({
      ok: false,
      status: 404,
      error: 'gone',
      kind: 'http',
    });
    const dropRecord = vi.fn().mockResolvedValue(undefined);
    const keep = vi.fn();

    await helpers.abortAndReply('failed', { dropRecord, keep });

    expect(dropRecord).toHaveBeenCalledTimes(1);
    expect(keep).not.toHaveBeenCalled();
    expect(mocks.writeInflightIfAbsent).not.toHaveBeenCalled();
    expect(mocks.handOffToRecovery).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      { jobId: 'job-1', rowId: 'row-1', status: 404, extraIds: [] },
      'Reroll dropped a record: the gateway refuses its abort for good; extra messages left untouched'
    );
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

  it('does not persist an abort-only record or hand off to recovery when abort returns 404', async () => {
    mocks.abortRerollAssistantMessage.mockResolvedValue({
      ok: false,
      status: 404,
      error: 'gone',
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

    expect(mocks.writeInflightIfAbsent).not.toHaveBeenCalled();
    expect(mocks.handOffToRecovery).not.toHaveBeenCalled();
  });
});
