/**
 * Unit tests for the memory-retirement functions: the exact where and data each
 * one writes, the `isLocked: false` guard, and that a DB error rejects.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Prisma } from '@tzurot/common-types/services/prisma';
import {
  deletePendings,
  deletePendingsOfMessages,
  deletePendingsOfOwner,
  pendingsLeft,
  retireMemories,
  retireMemoriesReturning,
} from './retireMemories.js';

function pendingDb(deleteMany = vi.fn().mockResolvedValue({ count: 2 })) {
  return {
    deleteMany,
    db: { pendingMemory: { deleteMany } } as unknown as Pick<
      Prisma.TransactionClient,
      'pendingMemory'
    >,
  };
}

function memoryDb(updateMany = vi.fn().mockResolvedValue({ count: 3 })) {
  return {
    updateMany,
    db: { memory: { updateMany } } as unknown as Pick<Prisma.TransactionClient, 'memory'>,
  };
}

function rawDb(executeRaw = vi.fn().mockResolvedValue(4)) {
  return {
    executeRaw,
    db: { $executeRaw: executeRaw } as unknown as Pick<Prisma.TransactionClient, '$executeRaw'>,
  };
}

describe('deletePendings', () => {
  it('deletes the pending rows matching the where, and reports the count', async () => {
    const { deleteMany, db } = pendingDb();
    const where = { id: { in: ['p-1', 'p-2'] } };

    const settled = await deletePendings(db, where);

    expect(deleteMany).toHaveBeenCalledWith({ where });
    expect(settled.count).toBe(2);
  });

  it('rejects on a DB error', async () => {
    const { db } = pendingDb(vi.fn().mockRejectedValue(new Error('db down')));

    await expect(deletePendings(db, {})).rejects.toThrow('db down');
  });
});

describe('deletePendingsOfMessages', () => {
  it('binds the message ids, personality and persona in the order the SQL reads them', async () => {
    const { executeRaw, db } = rawDb();

    const settled = await deletePendingsOfMessages(db, {
      messageIds: ['m-1', 'm-2'],
      personalityId: 'char-1',
      personaId: null,
    });

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(strings.join('?')).toContain('DELETE FROM pending_memories');
    expect(values).toEqual([['m-1', 'm-2'], 'char-1', 'char-1', null, null]);
    expect(settled.count).toBe(4);
  });

  it('rejects on a DB error', async () => {
    const { db } = rawDb(vi.fn().mockRejectedValue(new Error('raw failed')));

    await expect(
      deletePendingsOfMessages(db, { messageIds: ['m-1'], personalityId: null, personaId: null })
    ).rejects.toThrow('raw failed');
  });
});

describe('deletePendingsOfOwner', () => {
  it('limits the delete to the owner through a personas subquery, binding ids, personality and owner in order', async () => {
    const { executeRaw, db } = rawDb();

    const settled = await deletePendingsOfOwner(db, {
      ids: ['p-1', 'p-2'],
      personalityId: 'char-1',
      ownerId: 'owner-1',
    });

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    expect(sql).toContain('DELETE FROM pending_memories');
    expect(sql).toContain('SELECT id FROM personas WHERE owner_id =');
    expect(values).toEqual([['p-1', 'p-2'], 'char-1', 'owner-1']);
    expect(settled.count).toBe(4);
  });

  it('rejects on a DB error', async () => {
    const { db } = rawDb(vi.fn().mockRejectedValue(new Error('owner delete failed')));

    await expect(
      deletePendingsOfOwner(db, { ids: ['p-1'], personalityId: 'char-1', ownerId: 'owner-1' })
    ).rejects.toThrow('owner delete failed');
  });
});

describe('pendingsLeft', () => {
  it('is a settled step with count 0 and carries the reason', () => {
    const settled = pendingsLeft('no planned reply had one');

    expect(settled.count).toBe(0);
    expect(settled.reason).toBe('no planned reply had one');
  });
});

describe('retireMemories', () => {
  it('soft-deletes the memories matching the where, with isLocked false, and returns the count', async () => {
    const { updateMany, db } = memoryDb();
    const where = { messageIds: { hasSome: ['d-1'] }, visibility: 'normal' as const };

    const count = await retireMemories(db, pendingsLeft('test'), where);

    expect(updateMany).toHaveBeenCalledWith({
      where: { messageIds: { hasSome: ['d-1'] }, visibility: 'normal', isLocked: false },
      data: { visibility: 'deleted' },
    });
    expect(count).toBe(3);
  });

  it('keeps isLocked false when the caller asks for a locked memory', async () => {
    const { updateMany, db } = memoryDb();

    await retireMemories(db, pendingsLeft('test'), { isLocked: true });

    expect(updateMany.mock.calls[0][0].where.isLocked).toBe(false);
  });

  it('adds no visibility key when the caller gives none', async () => {
    const { updateMany, db } = memoryDb();

    await retireMemories(db, pendingsLeft('test'), { personaId: 'persona-1' });

    expect(updateMany.mock.calls[0][0].where).not.toHaveProperty('visibility');
  });

  it('rejects on a DB error', async () => {
    const { db } = memoryDb(vi.fn().mockRejectedValue(new Error('update failed')));

    await expect(retireMemories(db, pendingsLeft('test'), {})).rejects.toThrow('update failed');
  });
});

describe('retireMemoriesReturning', () => {
  function memoryReturningDb(
    updateManyAndReturn = vi.fn().mockResolvedValue([{ personalityId: 'p-1' }])
  ) {
    return {
      updateManyAndReturn,
      db: { memory: { updateManyAndReturn } } as unknown as Pick<
        Prisma.TransactionClient,
        'memory'
      >,
    };
  }

  it('soft-deletes with the same where and data as retireMemories, selecting personalityId', async () => {
    const { updateManyAndReturn, db } = memoryReturningDb();
    const where = { messageIds: { hasSome: ['d-1'] }, visibility: 'normal' as const };

    const rows = await retireMemoriesReturning(db, pendingsLeft('test'), where);

    expect(updateManyAndReturn).toHaveBeenCalledWith({
      where: { messageIds: { hasSome: ['d-1'] }, visibility: 'normal', isLocked: false },
      data: { visibility: 'deleted' },
      select: { personalityId: true },
    });
    expect(rows).toEqual([{ personalityId: 'p-1' }]);
  });

  it('keeps isLocked false when the caller asks for a locked memory', async () => {
    const { updateManyAndReturn, db } = memoryReturningDb();

    await retireMemoriesReturning(db, pendingsLeft('test'), { isLocked: true });

    expect(updateManyAndReturn.mock.calls[0][0].where.isLocked).toBe(false);
  });

  it('rejects on a DB error', async () => {
    const { db } = memoryReturningDb(vi.fn().mockRejectedValue(new Error('update failed')));

    await expect(retireMemoriesReturning(db, pendingsLeft('test'), {})).rejects.toThrow(
      'update failed'
    );
  });
});
