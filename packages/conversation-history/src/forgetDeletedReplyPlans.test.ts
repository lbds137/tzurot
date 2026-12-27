/**
 * Unit tests for `forgetDeletedReplyPlans`: sibling counting and transactional
 * pending-row retirement with reply re-planning.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type Prisma } from '@tzurot/common-types/services/prisma';
import { type DeletedReplyMemoryPlan } from './deletedReplyMemories.js';

const { mockPlanDeletedReplyMemories } = vi.hoisted(() => ({
  mockPlanDeletedReplyMemories: vi.fn(),
}));

vi.mock('./deletedReplyMemories.js', () => ({
  planDeletedReplyMemories: mockPlanDeletedReplyMemories,
}));

import {
  countSiblings,
  deletePendingsAndReplan,
  type PlannedReplyRow,
} from './forgetDeletedReplyPlans.js';

function makeRow(id: string): PlannedReplyRow {
  return {
    id,
    role: 'assistant',
    content: 'reply',
    channelId: 'ch-1',
    personaId: 'persona-1',
    personalityId: 'personality-1',
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
    discordMessageId: [`d-${id}`],
  };
}

function makePlan(over: Partial<DeletedReplyMemoryPlan> = {}): DeletedReplyMemoryPlan {
  return {
    memoryIds: [],
    chunkGroupIds: [],
    pendingIds: [],
    kept: 'none',
    ...over,
  };
}

describe('countSiblings', () => {
  it('counts distinct sibling ids across memories, chunk groups, and pendings, excluding any primary id', () => {
    const replies: DeletedReplyMemoryPlan[] = [
      makePlan({
        memoryIds: ['m-primary', 'm-sib'],
        chunkGroupIds: ['g-sib'],
        pendingIds: ['p-sib'],
        siblingIds: ['m-sib', 'g-sib', 'p-sib', 'unused'],
      }),
      makePlan({
        memoryIds: ['m-sib'],
        chunkGroupIds: ['g-sib'],
        siblingIds: ['g-sib'],
      }),
    ];

    // m-sib is primary on reply 2 so excluded; g-sib and p-sib remain distinct sibling ids.
    expect(countSiblings(replies)).toBe(2);
  });

  it('returns 0 when no reply carries siblingIds', () => {
    expect(countSiblings([makePlan({ memoryIds: ['m1'] })])).toBe(0);
  });
});

describe('deletePendingsAndReplan', () => {
  const deleteMany = vi.fn();
  const tx = {
    pendingMemory: { deleteMany },
  } as unknown as Prisma.TransactionClient;

  beforeEach(() => {
    vi.clearAllMocks();
    deleteMany.mockResolvedValue({ count: 1 });
    mockPlanDeletedReplyMemories.mockResolvedValue(makePlan());
  });

  it('skips pending deletion and replanning when no reply has pendingIds', async () => {
    const plan = makePlan({ memoryIds: ['m1'] });
    const result = await deletePendingsAndReplan(tx, [{ row: makeRow('a'), memory: plan }]);

    expect(result.plans).toEqual([plan]);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(mockPlanDeletedReplyMemories).not.toHaveBeenCalled();
  });

  it('deletes initial and late-enqueued pendings, preserves ambiguity, turns unmatched into none, and merges siblingIds', async () => {
    mockPlanDeletedReplyMemories
      .mockResolvedValueOnce(
        makePlan({
          memoryIds: ['m-new'],
          pendingIds: ['p-late'],
          siblingIds: ['m-new'],
          kept: 'unmatched',
        })
      )
      .mockResolvedValueOnce(makePlan({ kept: 'pinned' }));

    const rowA = makeRow('a');
    const rowB = makeRow('b');
    const rowC = makeRow('c');
    const result = await deletePendingsAndReplan(tx, [
      {
        row: rowA,
        memory: makePlan({ pendingIds: ['p1'], siblingIds: ['p1'], kept: 'none' }),
      },
      {
        row: rowB,
        memory: makePlan({ pendingIds: ['p2'], kept: 'ambiguous' }),
      },
      {
        row: rowC,
        memory: makePlan({ memoryIds: ['m-c'] }),
      },
    ]);

    expect(deleteMany.mock.calls).toEqual([
      [{ where: { id: { in: ['p1', 'p2'] } } }],
      [{ where: { id: { in: ['p-late'] } } }],
    ]);
    expect(mockPlanDeletedReplyMemories).toHaveBeenNthCalledWith(1, tx, rowA, ['a', 'b', 'c']);
    expect(mockPlanDeletedReplyMemories).toHaveBeenNthCalledWith(2, tx, rowB, ['a', 'b', 'c']);
    expect(result.plans).toEqual([
      {
        memoryIds: ['m-new'],
        chunkGroupIds: [],
        pendingIds: ['p1', 'p-late'],
        siblingIds: ['p1', 'm-new'],
        kept: 'none',
      },
      {
        memoryIds: [],
        chunkGroupIds: [],
        pendingIds: ['p2'],
        siblingIds: [],
        kept: 'ambiguous',
      },
      {
        memoryIds: ['m-c'],
        chunkGroupIds: [],
        pendingIds: [],
        kept: 'none',
      },
    ]);
  });
});
