/**
 * Unit tests for the deletion orchestration: ordering, guards on the writes,
 * failure behavior and logs. The plan itself is mocked here; the real chain
 * runs in `forgetDeletedMessages.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';

const mocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  plan: vi.fn(),
  facts: vi.fn(),
  lockedWarn: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mocks.info,
      warn: mocks.warn,
      error: mocks.error,
    }),
  };
});
vi.mock('./deletedReplyMemories.js', () => ({ planDeletedReplyMemories: mocks.plan }));
vi.mock('./memoryDeletionPropagation.js', () => ({
  propagateDeletionToFacts: mocks.facts,
  warnLockedRetained: mocks.lockedWarn,
}));

import { forgetDeletedMessages } from './forgetDeletedMessages.js';

const CAP = SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS;

function row(id: string, role: 'user' | 'assistant' = 'assistant', extra = {}) {
  return {
    id,
    role,
    content: 'text',
    channelId: 'channel-1',
    personaId: 'persona-1',
    personalityId: 'personality-1',
    createdAt: new Date(),
    discordMessageId: [`d-${id}`],
    ...extra,
  };
}

const reply = (over = {}) => ({
  memoryIds: [],
  chunkGroupIds: [],
  pendingIds: [],
  kept: 'none',
  ...over,
});

/** The exclusion both memory writes carry for the groups holding a pinned chunk. */
const keepPinned = (pinned: string[] = []) => ({
  OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: pinned } }],
});

const pinnedPage = (count: number, chunkGroupId: string) =>
  Array.from({ length: count }, () => ({ chunkGroupId }));

function makePrisma(rows: ReturnType<typeof row>[]) {
  const prisma = {
    conversationHistory: {
      findMany: vi.fn().mockResolvedValue(rows),
      updateMany: vi.fn().mockResolvedValue({ count: rows.length }),
    },
    memory: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    pendingMemory: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    personaPersonalityDigest: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
    $transaction: vi.fn(),
  };
  // The same mocks serve as the transaction client.
  prisma.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
    work(prisma)
  );
  return { prisma, client: prisma as unknown as PrismaClient };
}

describe('forgetDeletedMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.plan.mockReset().mockResolvedValue(reply());
    mocks.facts.mockReset();
    mocks.lockedWarn.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('runs no transaction when no live row is found', async () => {
    const { prisma, client } = makePrisma([]);

    expect(await forgetDeletedMessages(client, ['a'])).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('marks the digests pending before and after the transaction', async () => {
    const { prisma, client } = makePrisma([row('a'), row('b', 'user')]);

    await forgetDeletedMessages(client, ['a', 'b']);

    const marks = prisma.personaPersonalityDigest.updateMany.mock.invocationCallOrder;
    const commit = prisma.$transaction.mock.invocationCallOrder[0];
    // One pair across both rows: once before, once after.
    expect(marks).toHaveLength(2);
    expect(marks[0]).toBeLessThan(commit);
    expect(marks[1]).toBeGreaterThan(commit);
  });

  it('marks each distinct persona and personality pair, before and after', async () => {
    const other = { personaId: 'persona-2', personalityId: 'personality-2' };
    const { prisma, client } = makePrisma([row('a'), row('b', 'user', other), row('c')]);

    await forgetDeletedMessages(client, ['a', 'b', 'c']);

    const wheres = prisma.personaPersonalityDigest.updateMany.mock.calls.map(c => c[0].where);
    const pairs = [{ personaId: 'persona-1', personalityId: 'personality-1' }, other];
    expect(wheres).toEqual([...pairs, ...pairs]);
  });

  it('re-asserts the pin guard on the planned write and omits empty writes', async () => {
    mocks.plan.mockResolvedValue(reply({ memoryIds: ['m1'], chunkGroupIds: ['g1'] }));
    const { prisma, client } = makePrisma([row('a', 'assistant', { discordMessageId: [''] })]);

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.memory.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.memory.updateMany).toHaveBeenCalledWith({
      where: {
        AND: [{ OR: [{ id: { in: ['m1'] } }, { chunkGroupId: { in: ['g1'] } }] }, keepPinned()],
        visibility: 'normal',
        isLocked: false,
      },
      data: { visibility: 'deleted' },
    });
    expect(prisma.pendingMemory.deleteMany).not.toHaveBeenCalled();
    expect(mocks.lockedWarn).not.toHaveBeenCalled();
  });

  it('propagates over every deleted row id and deletes the planned pending rows', async () => {
    mocks.plan.mockResolvedValue(reply({ pendingIds: ['p1'] }));
    const { prisma, client } = makePrisma([row('u', 'user'), row('a')]);

    await forgetDeletedMessages(client, ['u', 'a']);

    expect(prisma.memory.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.memory.updateMany).toHaveBeenCalledWith({
      where: {
        messageIds: { hasSome: ['d-u', 'd-a'] },
        AND: [keepPinned()],
        visibility: 'normal',
        isLocked: false,
      },
      data: { visibility: 'deleted' },
    });
    expect(prisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['p1'] } },
    });
    // Once to plan, once more after its pending row is gone.
    expect(mocks.plan.mock.calls.map(call => call[1].id)).toEqual(['a', 'a']);
  });

  it('deletes pending rows, re-reads, then deletes memories and history, in that order', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ memoryIds: ['m1'], pendingIds: ['p1'] }))
      .mockResolvedValueOnce(reply({ memoryIds: ['m2'] }))
      .mockResolvedValueOnce(reply({ memoryIds: ['m3'], chunkGroupIds: ['g3'] }));
    const { prisma, client } = makePrisma([row('a'), row('b')]);

    await forgetDeletedMessages(client, ['a', 'b']);

    // Only the reply with a pending row is read again, and its second plan wins.
    expect(mocks.plan.mock.calls.map(call => call[1].id)).toEqual(['a', 'b', 'a']);
    expect(prisma.memory.updateMany.mock.calls[0][0].where.AND[0].OR).toEqual([
      { id: { in: ['m3', 'm2'] } },
      { chunkGroupId: { in: ['g3'] } },
    ]);
    const steps = [
      prisma.pendingMemory.deleteMany.mock.invocationCallOrder[0],
      mocks.plan.mock.invocationCallOrder[2],
      prisma.memory.updateMany.mock.invocationCallOrder[0],
      prisma.conversationHistory.updateMany.mock.invocationCallOrder[0],
    ];
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  it('deletes the pending rows of the deleted user messages once per pair, before the memories', async () => {
    const other = { personaId: 'persona-2', personalityId: 'personality-2' };
    const { prisma, client } = makePrisma([
      row('u1', 'user'),
      row('u2', 'user', { discordMessageId: ['d-copy', 'd-u2'] }),
      row('u3', 'user', other),
      row('no-id', 'user', { personaId: 'persona-3', discordMessageId: [''] }),
      row('a'),
    ]);

    await forgetDeletedMessages(client, ['u1', 'u2', 'u3', 'no-id', 'a']);

    // The bound values of each statement, without its text.
    const values = prisma.$executeRaw.mock.calls.map(call => call.slice(1));
    expect(values).toEqual([
      [['d-u1', 'd-copy', 'd-u2'], 'personality-1', 'personality-1', 'persona-1', 'persona-1'],
      [['d-u3'], 'personality-2', 'personality-2', 'persona-2', 'persona-2'],
    ]);
    const [lastDelete] = prisma.$executeRaw.mock.invocationCallOrder.slice(-1);
    expect(lastDelete).toBeLessThan(prisma.memory.updateMany.mock.invocationCallOrder[0]);
  });

  it('deletes a user message’s pending rows only under its own personality, not a persona’s other one', async () => {
    const { prisma, client } = makePrisma([
      row('u1', 'user'),
      row('u4', 'user', { personalityId: 'personality-2', discordMessageId: ['d-u4'] }),
      row('u5', 'user', { personaId: 'persona-2', discordMessageId: ['d-u5'] }),
    ]);

    await forgetDeletedMessages(client, ['u1', 'u4', 'u5']);

    const values = prisma.$executeRaw.mock.calls.map(call => call.slice(1));
    expect(values).toEqual([
      [['d-u1'], 'personality-1', 'personality-1', 'persona-1', 'persona-1'],
      [['d-u4'], 'personality-2', 'personality-2', 'persona-1', 'persona-1'],
      [['d-u5'], 'personality-1', 'personality-1', 'persona-2', 'persona-2'],
    ]);
  });

  it('deletes no pending row for a reread that finds none', async () => {
    mocks.plan.mockResolvedValueOnce(reply({ pendingIds: ['p1'] })).mockResolvedValueOnce(reply());
    const { prisma, client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.pendingMemory.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('counts no sibling forgotten when neither plan names a sibling', async () => {
    mocks.plan.mockResolvedValueOnce(reply({ pendingIds: ['p1'] })).mockResolvedValueOnce(reply());
    const { client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ siblingsForgotten: 0 });
  });

  it('plans one reply at a time', async () => {
    let running = 0;
    let peak = 0;
    mocks.plan.mockImplementation(async () => {
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      return reply();
    });
    const { client } = makePrisma([row('a'), row('b'), row('c')]);

    await forgetDeletedMessages(client, ['a', 'b', 'c']);

    expect(mocks.plan).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
  });

  it('leaves replies past the cap live and warns, keeping user rows', async () => {
    const replies = Array.from({ length: CAP + 2 }, (_, i) => row(`a${i}`));
    const rows = [...replies, row('u', 'user')];
    const { prisma, client } = makePrisma(rows);

    await forgetDeletedMessages(
      client,
      rows.map(r => r.id)
    );

    expect(mocks.plan).toHaveBeenCalledTimes(CAP);
    expect(prisma.conversationHistory.updateMany.mock.calls[0][0].where.id.in).toEqual([
      ...replies.slice(0, CAP).map(r => r.id),
      'u',
    ]);
    expect(mocks.warn).toHaveBeenCalledWith(
      { overflow: 2 },
      'More deleted replies than one pass forgets; the rest stay live for the next sync'
    );
  });

  it('does not warn at exactly the cap', async () => {
    const rows = Array.from({ length: CAP }, (_, i) => row(`a${i}`));
    const { client } = makePrisma(rows);

    await forgetDeletedMessages(
      client,
      rows.map(r => r.id)
    );

    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('logs each count and the forgotten ids', async () => {
    // A frozen clock pins the duration.
    vi.useFakeTimers();
    mocks.plan
      .mockResolvedValueOnce(
        reply({ memoryIds: ['m1'], chunkGroupIds: ['g1'], pendingIds: ['p1'] })
      )
      .mockResolvedValueOnce(reply({ kept: 'pinned' }))
      .mockResolvedValueOnce(reply({ kept: 'ambiguous' }))
      .mockResolvedValueOnce(reply({ kept: 'ambiguous' }))
      // The first reply's second read, after its pending row was deleted.
      .mockResolvedValueOnce(reply({ memoryIds: ['m2'], chunkGroupIds: ['g2'], kept: 'pinned' }));
    const { client } = makePrisma([row('a'), row('b'), row('c'), row('d'), row('s')]);

    await forgetDeletedMessages(client, ['a', 'b', 'c', 'd', 's'], ['s']);

    expect(mocks.info).toHaveBeenCalledWith(
      {
        count: 5,
        repliesForgotten: 1,
        pinnedKept: 2,
        ambiguousKept: 2,
        unmatchedKept: 0,
        unobservedKept: 1,
        memoriesForgotten: 0,
        quotesRemoved: 0,
        siblingsForgotten: 0,
        memoryIds: ['m2'],
        chunkGroupIds: ['g2'],
        pendingIds: ['p1'],
        durationMs: 0,
      },
      'Soft deleted 5 messages'
    );
  });

  it('logs how long the pass took', async () => {
    vi.useFakeTimers();
    mocks.plan.mockImplementation(async () => {
      vi.advanceTimersByTime(250);
      return reply();
    });
    const { client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ durationMs: 250 });
  });

  it('locks every planned and quoting history row once, before any write of the transaction', async () => {
    mocks.plan.mockResolvedValue(reply({ memoryIds: ['m1'], pendingIds: ['p1'] }));
    const { prisma, client } = makePrisma([row('u', 'user'), row('a')]);
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 'q1' }]).mockResolvedValueOnce([]);

    await forgetDeletedMessages(client, ['u', 'a']);

    const lockCallIndices = prisma.$queryRaw.mock.calls
      .map((call, idx) => ((call[0] as string[]).join('').includes('FOR UPDATE') ? idx : -1))
      .filter(idx => idx >= 0);
    expect(lockCallIndices).toHaveLength(1);
    const lockIdx = lockCallIndices[0];
    expect(prisma.$queryRaw.mock.calls[lockIdx][1]).toEqual(['u', 'a', 'q1']);
    const lock = prisma.$queryRaw.mock.invocationCallOrder[lockIdx];
    expect(lock).toBeGreaterThan(prisma.$transaction.mock.invocationCallOrder[0]);
    expect(lock).toBeLessThan(prisma.pendingMemory.deleteMany.mock.invocationCallOrder[0]);
    expect(lock).toBeLessThan(prisma.memory.updateMany.mock.invocationCallOrder[0]);
    expect(lock).toBeLessThan(prisma.conversationHistory.updateMany.mock.invocationCallOrder[0]);
    const quoteWriteIdx = prisma.$executeRaw.mock.calls.findIndex(call =>
      (call[0] as string[]).join('').includes('referencedMessages')
    );
    expect(quoteWriteIdx).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(prisma.$executeRaw.mock.invocationCallOrder[quoteWriteIdx]);
  });

  it('finds quoting rows from the oldest planned createdAt minus the lead budget and strips quotes after memory writes', async () => {
    mocks.plan.mockResolvedValue(reply({ memoryIds: ['m1'] }));
    const newer = new Date('2026-01-15T12:05:00.000Z');
    const older = new Date('2026-01-15T12:00:00.000Z');
    const middle = new Date('2026-01-15T12:02:00.000Z');
    const { prisma, client } = makePrisma([
      row('a', 'assistant', { createdAt: newer }),
      row('b', 'user', { createdAt: older }),
      row('c', 'user', { createdAt: middle }),
    ]);
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 'q1' }, { id: 'q2' }]).mockResolvedValueOnce([]);
    // First $executeRaw is deleteUserPendings; second is removeStoredQuotes.
    prisma.$executeRaw.mockResolvedValueOnce(0).mockResolvedValueOnce(2);

    await forgetDeletedMessages(client, ['a', 'b', 'c']);

    // Call 0: findRowsQuoting with oldest planned createdAt minus lead budget and all discordIds.
    expect(prisma.$queryRaw.mock.calls[0][1]).toEqual(
      new Date(older.getTime() - SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS)
    );
    expect(prisma.$queryRaw.mock.calls[0][2]).toEqual(['d-a', 'd-b', 'd-c']);

    // removeStoredQuotes runs after memory.updateMany with quoting row ids and discordIds.
    const quoteWriteIdx = prisma.$executeRaw.mock.calls.findIndex(call =>
      (call[0] as string[]).join('').includes('referencedMessages')
    );
    expect(quoteWriteIdx).toBeGreaterThanOrEqual(0);
    expect(prisma.$executeRaw.mock.calls[quoteWriteIdx].slice(1)).toEqual([
      ['q1', 'q2'],
      ['d-a', 'd-b', 'd-c'],
      ['d-a', 'd-b', 'd-c'],
    ]);
    expect(prisma.$executeRaw.mock.invocationCallOrder[quoteWriteIdx]).toBeGreaterThan(
      prisma.memory.updateMany.mock.invocationCallOrder[0]
    );
    expect(mocks.info.mock.calls[0][0]).toMatchObject({ quotesRemoved: 2 });
  });

  it('deduplicates ids in the lock when a planned row also quoted another deleted row', async () => {
    const { prisma, client } = makePrisma([row('u', 'user'), row('a')]);
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 'a' }, { id: 'q1' }]).mockResolvedValueOnce([]);

    await forgetDeletedMessages(client, ['u', 'a']);

    const lockCall = prisma.$queryRaw.mock.calls.find(call =>
      (call[0] as string[]).join('').includes('FOR UPDATE')
    );
    expect(lockCall?.[1]).toEqual(['u', 'a', 'q1']);
  });

  it('skips quote lookup and removal when no planned row has a Discord id', async () => {
    const { prisma, client } = makePrisma([row('a', 'assistant', { discordMessageId: [''] })]);

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect((prisma.$queryRaw.mock.calls[0][0] as string[]).join('')).toContain('FOR UPDATE');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(mocks.info.mock.calls[0][0]).toMatchObject({ quotesRemoved: 0 });
  });

  it('plans and replans with the ids of every reply judged this pass', async () => {
    mocks.plan.mockResolvedValue(reply({ pendingIds: ['p1'] }));
    const { client } = makePrisma([row('u', 'user'), row('a'), row('b'), row('s')]);

    await forgetDeletedMessages(client, ['u', 'a', 'b', 's'], ['s']);

    // Two plans and two rereads; the straddling reply counts as live.
    expect(mocks.plan.mock.calls.map(call => call[2])).toEqual(Array(4).fill(['a', 'b']));
  });

  it('leaves the overflow replies out of the ids forgotten this pass', async () => {
    const rows = Array.from({ length: CAP + 1 }, (_, i) => row(`a${i}`));
    const { client } = makePrisma(rows);

    await forgetDeletedMessages(
      client,
      rows.map(r => r.id)
    );

    expect(mocks.plan.mock.calls[0][2]).toEqual(rows.slice(0, CAP).map(r => r.id));
  });

  it('lists a shared id once, and counts no primary one as a sibling’s', async () => {
    const shared = { memoryIds: ['m1'], chunkGroupIds: ['g1'] };
    mocks.plan
      .mockResolvedValueOnce(reply(shared))
      .mockResolvedValueOnce(reply({ ...shared, siblingIds: ['m1', 'g1'] }));
    const { client } = makePrisma([row('a'), row('b')]);

    await forgetDeletedMessages(client, ['a', 'b']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({
      memoryIds: ['m1'],
      chunkGroupIds: ['g1'],
      siblingsForgotten: 0,
    });
  });

  it('counts a sibling id two replies hold once, and lists a shared pending id once', async () => {
    const found = { memoryIds: ['m-s'], siblingIds: ['m-s'] };
    mocks.plan
      .mockResolvedValueOnce(reply({ pendingIds: ['p1'] }))
      .mockResolvedValueOnce(reply({ pendingIds: ['p1'] }))
      .mockResolvedValueOnce(reply(found))
      .mockResolvedValueOnce(reply(found));
    const { client } = makePrisma([row('a'), row('b')]);

    await forgetDeletedMessages(client, ['a', 'b']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({
      memoryIds: ['m-s'],
      pendingIds: ['p1'],
      siblingsForgotten: 1,
    });
  });

  it('counts no sibling when neither read of a reply found one', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ pendingIds: ['p1'] }))
      .mockResolvedValueOnce(reply({ memoryIds: ['m1'] }));
    const { client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ siblingsForgotten: 0 });
  });

  it('counts the planned ids of each kind that were found for a sibling', async () => {
    mocks.plan
      .mockResolvedValueOnce(
        reply({
          memoryIds: ['m1', 'm2'],
          chunkGroupIds: ['g1'],
          // A sibling id the plan no longer holds is not counted.
          siblingIds: ['m2', 'g1', 'gone'],
        })
      )
      .mockResolvedValueOnce(reply({ memoryIds: ['m3'] }));
    const { client } = makePrisma([row('a'), row('b')]);

    await forgetDeletedMessages(client, ['a', 'b']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ siblingsForgotten: 2 });
  });

  it('carries the first plan’s sibling ids past the reread', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ pendingIds: ['p-s'], siblingIds: ['p-s'] }))
      // The deleted sibling pending row is gone; its memory has landed since.
      .mockResolvedValueOnce(reply({ memoryIds: ['m-s'], siblingIds: ['m-s'] }));
    const { client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ siblingsForgotten: 2 });
  });

  it('deletes a pending row that only the reread finds, and logs it', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ pendingIds: ['p1'] }))
      .mockResolvedValueOnce(reply({ pendingIds: ['p-late'] }));
    const { prisma, client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.pendingMemory.deleteMany.mock.calls).toEqual([
      [{ where: { id: { in: ['p1'] } } }],
      [{ where: { id: { in: ['p-late'] } } }],
    ]);
    expect(mocks.info.mock.calls[0][0]).toMatchObject({ pendingIds: ['p1', 'p-late'] });
  });

  it('marks no extra digest for a sibling’s memory', async () => {
    mocks.plan.mockResolvedValue(reply({ memoryIds: ['m-s'], siblingIds: ['m-s'] }));
    const { prisma, client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    const own = { personaId: 'persona-1', personalityId: 'personality-1' };
    const wheres = prisma.personaPersonalityDigest.updateMany.mock.calls.map(c => c[0].where);
    expect(wheres).toEqual([own, own]);
  });

  it('counts a reply forgotten through any one kind of row', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ memoryIds: ['m1'] }))
      .mockResolvedValueOnce(reply({ chunkGroupIds: ['g1'] }))
      .mockResolvedValueOnce(reply({ pendingIds: ['p1'] }));
    const { client } = makePrisma([row('a'), row('b'), row('c'), row('d')]);

    await forgetDeletedMessages(client, ['a', 'b', 'c', 'd']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ repliesForgotten: 3 });
  });

  it('reads pinned groups again after a full page, excluding those found', async () => {
    mocks.plan.mockResolvedValue(reply({ chunkGroupIds: ['g1', 'g2'] }));
    const { prisma, client } = makePrisma([row('a')]);
    prisma.memory.findMany
      .mockResolvedValueOnce(pinnedPage(50, 'g1'))
      .mockResolvedValueOnce(pinnedPage(1, 'g2'));

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.memory.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.memory.findMany).toHaveBeenLastCalledWith({
      where: {
        visibility: 'normal',
        isLocked: true,
        chunkGroupId: { not: null, notIn: ['g1'] },
        OR: [{ chunkGroupId: { in: ['g1', 'g2'] } }, { messageIds: { hasSome: ['d-a'] } }],
      },
      select: { chunkGroupId: true },
      orderBy: { id: 'asc' },
      take: 50,
    });
    expect(prisma.memory.updateMany.mock.calls[0][0].where.AND[1]).toEqual(
      keepPinned(['g1', 'g2'])
    );
  });

  it('reads pinned groups once when the page is short', async () => {
    const { prisma, client } = makePrisma([row('a')]);
    prisma.memory.findMany.mockResolvedValueOnce(pinnedPage(49, 'g1'));

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.memory.findMany).toHaveBeenCalledTimes(1);
  });

  it('reads no pinned groups when there is nothing to write', async () => {
    const { prisma, client } = makePrisma([row('a', 'assistant', { discordMessageId: [''] })]);

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.memory.findMany).not.toHaveBeenCalled();
    expect(prisma.memory.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the pinned groups out of both memory writes', async () => {
    mocks.plan.mockResolvedValue(reply({ memoryIds: ['m1'] }));
    const { prisma, client } = makePrisma([row('a')]);
    prisma.memory.findMany.mockResolvedValueOnce(pinnedPage(1, 'g9'));

    await forgetDeletedMessages(client, ['a']);

    const wheres = prisma.memory.updateMany.mock.calls.map(call => call[0].where);
    expect(wheres).toHaveLength(2);
    expect(wheres[0].AND[1]).toEqual(keepPinned(['g9']));
    expect(wheres[1].AND).toEqual([keepPinned(['g9'])]);
  });

  it('gives the transaction the main pool’s options, resolved at the call', async () => {
    vi.stubEnv('DB_MAIN_LOCK_TIMEOUT_MS', '10000');
    const { prisma, client } = makePrisma([row('a')]);

    await forgetDeletedMessages(client, ['a']);

    expect(prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: 50_000, maxWait: 10_000 });
  });

  it('logs the rows the two writes changed, added up', async () => {
    mocks.plan.mockResolvedValue(reply({ memoryIds: ['m1'] }));
    const { prisma, client } = makePrisma([row('a')]);
    prisma.memory.updateMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 3 });

    await forgetDeletedMessages(client, ['a']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ memoriesForgotten: 5 });
  });

  it('counts the replies of which nothing was found', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ kept: 'unmatched' }))
      .mockResolvedValueOnce(reply({ kept: 'unmatched' }))
      .mockResolvedValueOnce(reply());
    const { client } = makePrisma([row('a'), row('b'), row('c')]);

    await forgetDeletedMessages(client, ['a', 'b', 'c']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ unmatchedKept: 2 });
  });

  it('keeps the first plan’s ambiguity, and calls no found pending row unmatched', async () => {
    mocks.plan
      .mockResolvedValueOnce(reply({ pendingIds: ['p1'] }))
      .mockResolvedValueOnce(reply({ pendingIds: ['p2'], kept: 'ambiguous' }))
      // The rereads, after both pending rows were deleted.
      .mockResolvedValueOnce(reply({ kept: 'unmatched' }))
      .mockResolvedValueOnce(reply());
    const { client } = makePrisma([row('a'), row('b')]);

    await forgetDeletedMessages(client, ['a', 'b']);

    expect(mocks.info.mock.calls[0][0]).toMatchObject({ unmatchedKept: 0, ambiguousKept: 1 });
  });

  it('retires facts only when a memory changed', async () => {
    const unchanged = makePrisma([row('a')]);
    await forgetDeletedMessages(unchanged.client, ['a']);
    expect(mocks.facts).not.toHaveBeenCalled();

    const changed = makePrisma([row('a')]);
    changed.prisma.memory.updateMany.mockResolvedValue({ count: 1 });
    await forgetDeletedMessages(changed.client, ['a']);
    expect(mocks.facts).toHaveBeenCalledWith(changed.client);
  });

  it('logs a failed second digest mark and still returns the count', async () => {
    const { prisma, client } = makePrisma([row('a')]);
    const error = new Error('mark failed');
    prisma.personaPersonalityDigest.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(error);

    expect(await forgetDeletedMessages(client, ['a'])).toBe(1);
    expect(mocks.error).toHaveBeenCalledWith(
      { err: error },
      'Failed to re-mark digests pending after a deletion (non-fatal)'
    );
  });

  it('logs a failed pinned-memory count and still returns the count', async () => {
    const error = new Error('count failed');
    mocks.lockedWarn.mockRejectedValue(error);
    const { client } = makePrisma([row('a')]);

    expect(await forgetDeletedMessages(client, ['a'])).toBe(1);
    expect(mocks.lockedWarn).toHaveBeenCalledWith(client, ['d-a']);
    expect(mocks.error).toHaveBeenCalledWith(
      { err: error },
      'Failed to count pinned memories kept by a deletion (non-fatal)'
    );
  });

  it('rejects, running no transaction, when the first digest mark fails', async () => {
    const { prisma, client } = makePrisma([row('a')]);
    prisma.personaPersonalityDigest.updateMany.mockRejectedValue(new Error('mark failed'));

    await expect(forgetDeletedMessages(client, ['a'])).rejects.toThrow('mark failed');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  describe('quote-text cutting follow-up', () => {
    it('cuts deleted quotes from surviving quoting rows before propagateDeletionToFacts and logs cut counts', async () => {
      const { prisma, client } = makePrisma([row('a', 'user', { content: 'deleted quote text' })]);
      // 1st findMany: deleted rows; 2nd findMany: surviving quoting rows inside commitDeletion.
      prisma.conversationHistory.findMany
        .mockResolvedValueOnce([row('a', 'user', { content: 'deleted quote text' })])
        .mockResolvedValueOnce([
          {
            channelId: 'channel-2',
            personalityId: 'personality-2',
            personaId: 'persona-2',
            discordMessageId: ['d-q1'],
            messageMetadata: {
              referencedMessages: [{ discordMessageId: 'd-a', content: 'deleted quote text' }],
            },
          },
        ]);
      // 1st $queryRaw: findRowsQuoting (returns deleted 'a' and surviving 'q1');
      // 2nd $queryRaw: lockHistoryRows;
      // 3rd $queryRaw: pending_memories lookup in cutQuotesFromMemories.
      prisma.$queryRaw
        .mockResolvedValueOnce([{ id: 'a' }, { id: 'q1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'p-q1',
            text: '{user}: reacting\n\n[Referenced content: deleted quote text]\n{assistant}: ok',
          },
        ]);
      prisma.memory.updateMany.mockResolvedValue({ count: 1 });
      // 1st memory.findMany: pinnedChunkGroups; 2nd memory.findMany: quoting memories.
      prisma.memory.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: 'm-q1',
          content:
            '{user}: reacting\n\n[Referenced content: deleted quote text\n\nkept quote]\n{assistant}: ok',
          messageIds: ['d-q1'],
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: 'm-locked',
          content: '{user}: pin\n\n[Referenced content: deleted quote text]\n{assistant}: ok',
          messageIds: ['d-q1'],
          isLocked: true,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
        {
          id: 'm-chunked',
          content: '{user}: chunk\n\n[Referenced content: deleted quote text]\n{assistant}: ok',
          messageIds: ['d-q1'],
          isLocked: false,
          chunkGroupId: 'cg-1',
          factsExtractedAt: null,
        },
      ]);
      // Pending updateMany mock for cutQuotesFromMemories.
      (prisma.pendingMemory as Record<string, unknown>).updateMany = vi
        .fn()
        .mockResolvedValue({ count: 1 });
      const writeMemoryContent = vi.fn().mockResolvedValue(true);
      const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

      await forgetDeletedMessages(client, ['a'], [], {
        writeMemoryContent,
        enqueueFactExtraction,
      });

      // Only surviving quoting row 'q1' (not deleted 'a') is fetched inside the transaction,
      // including messageMetadata, BEFORE removeStoredQuotes strips referencedMessages.
      expect(prisma.conversationHistory.findMany).toHaveBeenNthCalledWith(2, {
        where: { id: { in: ['q1'] } },
        select: {
          channelId: true,
          personalityId: true,
          personaId: true,
          discordMessageId: true,
          messageMetadata: true,
        },
        take: 1,
      });
      const removeQuotesIdx = prisma.$executeRaw.mock.calls.findIndex(call =>
        (call[0] as string[]).join('').includes('referencedMessages')
      );
      expect(removeQuotesIdx).toBeGreaterThanOrEqual(0);
      expect(prisma.conversationHistory.findMany.mock.invocationCallOrder[1]).toBeLessThan(
        prisma.$executeRaw.mock.invocationCallOrder[removeQuotesIdx]
      );
      expect(writeMemoryContent).toHaveBeenCalledWith(
        'm-q1',
        '{user}: reacting\n\n[Referenced content: kept quote]\n{assistant}: ok'
      );
      expect(enqueueFactExtraction).toHaveBeenCalledWith({
        channelId: 'channel-2',
        personalityId: 'personality-2',
        sourceMemoryIds: ['m-q1'],
      });
      // Quote cutting runs BEFORE propagateDeletionToFacts.
      expect(writeMemoryContent.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.facts.mock.invocationCallOrder[0]
      );
      expect(mocks.info).toHaveBeenCalledWith(
        expect.objectContaining({
          quoteMemoriesCut: 1,
          quotePendingsCut: 1,
          quoteLockedSkipped: 1,
          quoteChunkedSkipped: 1,
        }),
        'Soft deleted 1 messages'
      );
    });

    it('uses the stored referencedMessages snapshot when deleted history content differs (F1) and isolates needles per quoting row (F2)', async () => {
      const deletedRows = [
        row('a', 'user', { content: 'edited history content for A' }),
        row('b', 'user', { content: 'shared text from B' }),
      ];
      const { prisma, client } = makePrisma(deletedRows);
      prisma.conversationHistory.findMany.mockResolvedValueOnce(deletedRows).mockResolvedValueOnce([
        {
          channelId: 'channel-1',
          personalityId: 'personality-1',
          personaId: 'persona-1',
          discordMessageId: ['d-q1'],
          messageMetadata: {
            referencedMessages: [
              { discordMessageId: 'd-a', content: 'original snapshot text for A' },
              { discordMessageId: 'd-c-surviving', content: 'shared text from B' },
            ],
          },
        },
        {
          channelId: 'channel-1',
          personalityId: 'personality-1',
          personaId: 'persona-1',
          discordMessageId: ['d-q2'],
          messageMetadata: {
            referencedMessages: [{ discordMessageId: 'd-b', content: 'shared text from B' }],
          },
        },
      ]);
      prisma.$queryRaw
        .mockResolvedValueOnce([{ id: 'q1' }, { id: 'q2' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      prisma.memory.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: 'm-q1',
          content:
            '{user}: reply to A and C\n\n[Referenced content: original snapshot text for A\n\nshared text from B]\n{assistant}: ok',
          messageIds: ['d-q1'],
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
        {
          id: 'm-q2',
          content:
            '{user}: reply to B\n\n[Referenced content: shared text from B]\n{assistant}: ok',
          messageIds: ['d-q2'],
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
      ]);
      const writeMemoryContent = vi.fn().mockResolvedValue(true);

      await forgetDeletedMessages(client, ['a', 'b'], [], { writeMemoryContent });

      expect(writeMemoryContent).toHaveBeenCalledTimes(2);
      // F1: original snapshot for A is cut even though history content changed.
      // F2: surviving C ("shared text from B") stays untouched on Q1.
      expect(writeMemoryContent).toHaveBeenCalledWith(
        'm-q1',
        '{user}: reply to A and C\n\n[Referenced content: shared text from B]\n{assistant}: ok'
      );
      expect(writeMemoryContent).toHaveBeenCalledWith(
        'm-q2',
        '{user}: reply to B\n{assistant}: ok'
      );
    });

    it('logs zero cut counts and skips quoting-row fetch when hooks are provided but no quoting rows exist', async () => {
      const { prisma, client } = makePrisma([row('a', 'user')]);
      const writeMemoryContent = vi.fn().mockResolvedValue(true);

      await forgetDeletedMessages(client, ['a'], [], { writeMemoryContent });

      expect(prisma.conversationHistory.findMany).toHaveBeenCalledTimes(1);
      expect(writeMemoryContent).not.toHaveBeenCalled();
      expect(mocks.info).toHaveBeenCalledWith(
        expect.objectContaining({
          quoteMemoriesCut: 0,
          quotePendingsCut: 0,
          quoteLockedSkipped: 0,
          quoteChunkedSkipped: 0,
        }),
        'Soft deleted 1 messages'
      );
    });

    it('skips quoting-row fetch when every quoting row is itself being deleted in this pass', async () => {
      const { prisma, client } = makePrisma([row('a', 'user')]);
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValueOnce([]);
      const writeMemoryContent = vi.fn().mockResolvedValue(true);

      await forgetDeletedMessages(client, ['a'], [], { writeMemoryContent });

      expect(prisma.conversationHistory.findMany).toHaveBeenCalledTimes(1);
      expect(writeMemoryContent).not.toHaveBeenCalled();
      expect(mocks.info).toHaveBeenCalledWith(
        expect.objectContaining({ quoteMemoriesCut: 0 }),
        'Soft deleted 1 messages'
      );
    });

    it('skips quoting-row fetch when hooks are omitted even if surviving quoting rows exist', async () => {
      const { prisma, client } = makePrisma([row('a', 'user')]);
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'q1' }]).mockResolvedValueOnce([]);

      await forgetDeletedMessages(client, ['a']);

      expect(prisma.conversationHistory.findMany).toHaveBeenCalledTimes(1);
      expect(mocks.info.mock.calls[0][0]).not.toHaveProperty('quoteMemoriesCut');
    });
  });

  describe('locked deferral recheck (options.expectedDeferralFirstId)', () => {
    it('deletes rows still carrying proxyRepostDeferral with matching or undefined expected first id, using the locked discordMessageId', async () => {
      const planned = [
        row('u1', 'user', { discordMessageId: ['d-u1'] }),
        row('u2', 'user', { discordMessageId: ['d-u2-old'] }),
      ];
      const { prisma, client } = makePrisma(planned);
      prisma.conversationHistory.findMany.mockResolvedValueOnce(planned).mockResolvedValueOnce([
        {
          id: 'u1',
          deletedAt: null,
          discordMessageId: ['d-u1'],
          messageMetadata: { proxyRepostDeferral: { deferredAt: '2026-06-01T10:00:00.000Z' } },
        },
        {
          id: 'u2',
          deletedAt: null,
          discordMessageId: ['d-u2-fresh', ''],
          messageMetadata: { proxyRepostDeferral: 'corrupt' },
        },
      ]);

      const deleted = await forgetDeletedMessages(client, ['u1', 'u2'], [], undefined, {
        expectedDeferralFirstId: new Map<string, string | undefined>([
          ['u1', 'd-u1'],
          ['u2', undefined],
        ]),
      });

      expect(deleted).toBe(2);
      expect(prisma.conversationHistory.findMany).toHaveBeenNthCalledWith(2, {
        where: { id: { in: ['u1', 'u2'] } },
        select: {
          id: true,
          deletedAt: true,
          discordMessageId: true,
          messageMetadata: true,
        },
        take: 2,
      });
      expect(prisma.memory.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            messageIds: { hasSome: ['d-u1', 'd-u2-fresh'] },
          }),
        })
      );
      expect(prisma.conversationHistory.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['u1', 'u2'] }, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mocks.lockedWarn).toHaveBeenCalledWith(client, ['d-u1', 'd-u2-fresh']);
    });

    it('skips rows whose deferral was cleared or first id changed, excluding them from all writes and follow-up', async () => {
      const other = { personaId: 'persona-2', personalityId: 'personality-2' };
      const planned = [
        row('u-keep', 'user', { content: 'keep deleted text' }),
        row('u-moved', 'user', { ...other, content: 'rescued text' }),
        row('a-cleared', 'assistant', { ...other }),
      ];
      mocks.plan.mockResolvedValueOnce(reply({ memoryIds: ['m-cleared'] }));
      const { prisma, client } = makePrisma(planned);
      prisma.conversationHistory.findMany
        .mockResolvedValueOnce(planned)
        .mockResolvedValueOnce([
          {
            id: 'u-keep',
            deletedAt: null,
            discordMessageId: ['d-u-keep'],
            messageMetadata: { proxyRepostDeferral: {} },
          },
          {
            id: 'u-moved',
            deletedAt: null,
            discordMessageId: ['d-copy', 'd-u-moved'],
            messageMetadata: { proxyRepostDeferral: {} },
          },
          {
            id: 'a-cleared',
            deletedAt: null,
            discordMessageId: ['d-a-cleared'],
            messageMetadata: {},
          },
        ])
        // Surviving quoting row fetch includes u-moved because it was skipped!
        .mockResolvedValueOnce([
          {
            channelId: 'channel-1',
            personalityId: 'personality-2',
            personaId: 'persona-2',
            discordMessageId: ['d-copy', 'd-u-moved'],
            messageMetadata: {
              referencedMessages: [{ discordMessageId: 'd-u-keep', content: 'keep deleted text' }],
            },
          },
        ]);
      prisma.conversationHistory.updateMany.mockResolvedValue({ count: 1 });
      prisma.$queryRaw
        .mockResolvedValueOnce([{ id: 'u-moved' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      const writeMemoryContent = vi.fn().mockResolvedValue(true);

      const deleted = await forgetDeletedMessages(
        client,
        ['u-keep', 'u-moved', 'a-cleared'],
        [],
        { writeMemoryContent },
        {
          expectedDeferralFirstId: new Map<string, string | undefined>([
            ['u-keep', 'd-u-keep'],
            ['u-moved', 'd-u-moved'],
            ['a-cleared', 'd-a-cleared'],
          ]),
        }
      );

      expect(deleted).toBe(1);
      // Only u-keep's memory & history are deleted; a-cleared's planned reply memory is NOT deleted.
      expect(prisma.memory.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.memory.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            messageIds: { hasSome: ['d-u-keep'] },
          }),
        })
      );
      expect(prisma.conversationHistory.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['u-keep'] }, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      // Surviving quoting row fetch asked for u-moved (not excluded since it survived).
      expect(prisma.conversationHistory.findMany).toHaveBeenNthCalledWith(3, {
        where: { id: { in: ['u-moved'] } },
        select: {
          channelId: true,
          personalityId: true,
          personaId: true,
          discordMessageId: true,
          messageMetadata: true,
        },
        take: 1,
      });
      // Post-commit digest mark runs only for u-keep's pair (2 pre-commit + 1 post-commit).
      const digestWheres = prisma.personaPersonalityDigest.updateMany.mock.calls.map(
        c => c[0].where
      );
      expect(digestWheres).toEqual([
        { personaId: 'persona-1', personalityId: 'personality-1' },
        other,
        { personaId: 'persona-1', personalityId: 'personality-1' },
      ]);
      expect(mocks.lockedWarn).toHaveBeenCalledWith(client, ['d-u-keep']);
    });

    it('returns 0 and skips all writes and post-commit follow-up when every planned row is skipped by the deferral recheck', async () => {
      const planned = [row('u1', 'user'), row('u2', 'user')];
      const { prisma, client } = makePrisma(planned);
      prisma.conversationHistory.findMany.mockResolvedValueOnce(planned).mockResolvedValueOnce([
        {
          id: 'u1',
          deletedAt: null,
          discordMessageId: ['d-copy', 'd-u1'],
          messageMetadata: {},
        },
        {
          id: 'u2',
          deletedAt: new Date(),
          discordMessageId: ['d-u2'],
          messageMetadata: { proxyRepostDeferral: {} },
        },
      ]);
      const writeMemoryContent = vi.fn().mockResolvedValue(true);

      const deleted = await forgetDeletedMessages(
        client,
        ['u1', 'u2'],
        [],
        { writeMemoryContent },
        {
          expectedDeferralFirstId: new Map<string, string | undefined>([
            ['u1', 'd-u1'],
            ['u2', 'd-u2'],
          ]),
        }
      );

      expect(deleted).toBe(0);
      expect(prisma.pendingMemory.deleteMany).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
      expect(prisma.conversationHistory.updateMany).not.toHaveBeenCalled();
      // Only pre-commit markAll ran (1 call for the single pair), no post-commit markAll.
      expect(prisma.personaPersonalityDigest.updateMany).toHaveBeenCalledTimes(1);
      expect(mocks.lockedWarn).not.toHaveBeenCalled();
      expect(mocks.facts).not.toHaveBeenCalled();
      expect(writeMemoryContent).not.toHaveBeenCalled();
      expect(mocks.info.mock.calls[0][0]).toMatchObject({
        count: 0,
        memoriesForgotten: 0,
        quotesRemoved: 0,
      });
      expect(mocks.info.mock.calls[0][0]).not.toHaveProperty('quoteMemoriesCut');
    });

    it('still runs post-commit follow-up outside deferral mode when updateMany reports 0 deleted rows (concurrent soft-delete)', async () => {
      const planned = [row('u1', 'user', { content: 'raced quote text' })];
      const { prisma, client } = makePrisma(planned);
      prisma.conversationHistory.findMany.mockResolvedValueOnce(planned).mockResolvedValueOnce([
        {
          channelId: 'channel-2',
          personalityId: 'personality-2',
          personaId: 'persona-2',
          discordMessageId: ['d-q1'],
          messageMetadata: {
            referencedMessages: [{ discordMessageId: 'd-u1', content: 'raced quote text' }],
          },
        },
      ]);
      prisma.conversationHistory.updateMany.mockResolvedValue({ count: 0 });
      prisma.memory.updateMany.mockResolvedValue({ count: 1 });
      prisma.$queryRaw
        .mockResolvedValueOnce([{ id: 'q1' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      prisma.memory.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: 'm-q1',
          content: '{user}: reply\n\n[Referenced content: raced quote text]\n{assistant}: ok',
          messageIds: ['d-q1'],
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: null,
        },
      ]);
      const writeMemoryContent = vi.fn().mockResolvedValue(true);

      const deleted = await forgetDeletedMessages(client, ['u1'], [], { writeMemoryContent });

      expect(deleted).toBe(0);
      expect(writeMemoryContent).toHaveBeenCalledWith('m-q1', '{user}: reply\n{assistant}: ok');
      expect(mocks.facts).toHaveBeenCalledWith(client);
      // Pre-commit + post-commit markAll both ran.
      expect(prisma.personaPersonalityDigest.updateMany).toHaveBeenCalledTimes(2);
      expect(mocks.lockedWarn).toHaveBeenCalledWith(client, ['d-u1']);
    });
  });
});
