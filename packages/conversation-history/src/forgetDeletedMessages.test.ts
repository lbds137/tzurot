/**
 * Unit tests for the deletion orchestration: ordering, guards on the writes,
 * failure behavior and logs. The plan itself is mocked here; the real chain
 * runs in `forgetDeletedMessages.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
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

function makePrisma(rows: ReturnType<typeof row>[]) {
  const prisma = {
    conversationHistory: {
      findMany: vi.fn().mockResolvedValue(rows),
      updateMany: vi.fn().mockResolvedValue({ count: rows.length }),
    },
    memory: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    pendingMemory: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    personaPersonalityDigest: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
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
        OR: [{ id: { in: ['m1'] } }, { chunkGroupId: { in: ['g1'] } }],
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
    expect(prisma.memory.updateMany.mock.calls[0][0].where.OR).toEqual([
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
        unobservedKept: 1,
        memoryIds: ['m2'],
        chunkGroupIds: ['g2'],
        pendingIds: ['p1'],
      },
      'Soft deleted 5 messages'
    );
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
});
