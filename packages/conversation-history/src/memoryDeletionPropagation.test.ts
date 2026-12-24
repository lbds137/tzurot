import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

// Hoisted (not fresh per call) so assertions can reach them: several branches
// in this module have NO observable except their log line — the swallowed
// failure and the locked-retention warning both return undefined either way, so
// a test that only checks the return value cannot tell them from silence.
const { mockInfo, mockWarn, mockError } = vi.hoisted(() => ({
  mockInfo: vi.fn(),
  mockWarn: vi.fn(),
  mockError: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: mockInfo, warn: mockWarn, error: mockError }),
  };
});

import {
  deletePendingMemoriesForMessages,
  propagateDeletionToFacts,
  propagateDeletionToMemories,
} from './memoryDeletionPropagation.js';
import { pendingsLeft } from './retireMemories.js';

describe('deletePendingMemoriesForMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function pendingPrisma(executeRaw = vi.fn().mockResolvedValue(2)) {
    return { prisma: { $executeRaw: executeRaw } as unknown as PrismaClient, executeRaw };
  }

  it('binds the non-empty ids and logs how many rows went', async () => {
    const { prisma, executeRaw } = pendingPrisma();

    await deletePendingMemoriesForMessages(prisma, ['m1', '', 'm2']);

    expect(executeRaw.mock.calls[0].slice(1)).toEqual([['m1', 'm2'], null, null, null, null]);
    expect(mockInfo).toHaveBeenCalledWith(
      { pendingDeleted: 2, sourceMessages: 2 },
      'Deleted pending memories of purged messages'
    );
  });

  it('binds the scope’s persona when it has one, and null when it is empty or absent', async () => {
    const withPersona = pendingPrisma();
    await deletePendingMemoriesForMessages(withPersona.prisma, ['m1'], {
      personalityId: 'personality-1',
      personaId: 'persona-1',
    });
    expect(withPersona.executeRaw.mock.calls[0].slice(1)).toEqual([
      ['m1'],
      'personality-1',
      'personality-1',
      'persona-1',
      'persona-1',
    ]);

    const emptyPersona = pendingPrisma();
    await deletePendingMemoriesForMessages(emptyPersona.prisma, ['m1'], {
      personalityId: 'personality-1',
      personaId: '',
    });
    expect(emptyPersona.executeRaw.mock.calls[0].slice(1)).toEqual([
      ['m1'],
      'personality-1',
      'personality-1',
      null,
      null,
    ]);

    const noPersona = pendingPrisma();
    await deletePendingMemoriesForMessages(noPersona.prisma, ['m1'], {
      personalityId: 'personality-1',
    });
    expect(noPersona.executeRaw.mock.calls[0].slice(1)).toEqual([
      ['m1'],
      'personality-1',
      'personality-1',
      null,
      null,
    ]);
  });

  it('logs nothing when no row matched', async () => {
    const { prisma } = pendingPrisma(vi.fn().mockResolvedValue(0));

    await deletePendingMemoriesForMessages(prisma, ['m1']);

    expect(mockInfo).not.toHaveBeenCalled();
  });

  it('swallows and logs a failure', async () => {
    const error = new Error('boom');
    const { prisma } = pendingPrisma(vi.fn().mockRejectedValue(error));

    await expect(deletePendingMemoriesForMessages(prisma, ['m1'])).resolves.toMatchObject({
      count: 0,
      reason: 'the pending delete failed; see the error log',
    });

    expect(mockError).toHaveBeenCalledWith(
      { err: error },
      'Pending memory deletion failed (non-fatal)'
    );
  });

  it('does not query without ids', async () => {
    const { prisma, executeRaw } = pendingPrisma();

    await expect(deletePendingMemoriesForMessages(prisma, [])).resolves.toMatchObject({
      reason: 'no message ids',
    });
    await deletePendingMemoriesForMessages(prisma, ['']);

    expect(executeRaw).not.toHaveBeenCalled();
  });
});

function makePrisma(
  overrides: {
    updateCount?: number;
    lockedCount?: number;
    factsRetired?: number;
    curationRetained?: number;
  } = {}
) {
  const updateMany = vi.fn().mockResolvedValue({ count: overrides.updateCount ?? 1 });
  const findMany = vi.fn().mockResolvedValue([]);
  const count = vi.fn().mockResolvedValue(overrides.lockedCount ?? 0);
  const $executeRaw = vi.fn().mockResolvedValue(overrides.factsRetired ?? 0);
  const $queryRaw = vi.fn().mockResolvedValue([{ count: overrides.curationRetained ?? 0 }]);
  return {
    prisma: {
      memory: { updateMany, findMany, count },
      $executeRaw,
      $queryRaw,
    } as unknown as PrismaClient,
    updateMany,
    findMany,
    count,
    $executeRaw,
    $queryRaw,
  };
}

describe('propagateDeletionToMemories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('still runs the memory step when the pending delete failed', async () => {
    // The purge hands the memory step whatever the pending step returned. A
    // failed pending delete must not keep the memories the user asked to delete.
    const { prisma, updateMany, $executeRaw } = makePrisma();
    $executeRaw.mockRejectedValueOnce(new Error('boom'));

    const settled = await deletePendingMemoriesForMessages(prisma, ['m1']);
    await propagateDeletionToMemories(prisma, settled, ['m1']);

    expect(settled.reason).toBe('the pending delete failed; see the error log');
    expect(updateMany).toHaveBeenCalledWith({
      where: { messageIds: { hasSome: ['m1'] }, visibility: 'normal', isLocked: false },
      data: { visibility: 'deleted' },
    });
  });

  it('soft-deletes the memories linked to the deleted turns', async () => {
    const { prisma, updateMany } = makePrisma();

    await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
      'm1',
      'm2',
    ]);

    expect(updateMany).toHaveBeenCalledWith({
      where: { messageIds: { hasSome: ['m1', 'm2'] }, visibility: 'normal', isLocked: false },
      // 'deleted' is the visibility the RAG retrieval filter excludes — a HARD
      // delete here would break the memory's own undo/browse surfaces.
      data: { visibility: 'deleted' },
    });
  });

  it('never touches locked memories — a user pin outranks source deletion', async () => {
    const { prisma, updateMany } = makePrisma();

    await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), ['m1']);

    expect(updateMany.mock.calls[0][0].where.isLocked).toBe(false);
  });

  it('does nothing when there are no ids to propagate', async () => {
    const { prisma, updateMany, count } = makePrisma();

    await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), []);
    await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), ['']);

    expect(updateMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  describe('the locked-retention warning', () => {
    it('counts exactly the locked, still-normal memories for those turns', async () => {
      const { prisma, count } = makePrisma({ lockedCount: 2 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      // The mirror image of the update's filter. If this query drifted — wrong
      // isLocked, wrong visibility, missing id scope — the warning would report
      // a number that means something else, and the pin-vs-deletion tension it
      // exists to surface would go quiet or cry wolf.
      expect(count).toHaveBeenCalledWith({
        where: { messageIds: { hasSome: ['m1'] }, visibility: 'normal', isLocked: true },
      });
    });

    it('warns, with the count, when pinned memories survive a source deletion', async () => {
      const { prisma } = makePrisma({ lockedCount: 3 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect(mockWarn).toHaveBeenCalledTimes(1);
      expect(mockWarn.mock.calls[0][0]).toMatchObject({ lockedRetained: 3 });
    });

    it('stays quiet when nothing was pinned — the warning must mean something', async () => {
      const { prisma } = makePrisma({ lockedCount: 0 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect(mockWarn).not.toHaveBeenCalled();
    });
  });

  describe('the propagation log', () => {
    it('reports how many memories were retired', async () => {
      const { prisma } = makePrisma({ updateCount: 4 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect(mockInfo).toHaveBeenCalledTimes(1);
      expect(mockInfo.mock.calls[0][0]).toMatchObject({ memoriesDeleted: 4 });
    });

    it('stays quiet when the deletion touched no memories', async () => {
      // The common case by far — most turns produce no memory at all. Logging
      // a zero on every purged batch would bury the lines that matter.
      const { prisma } = makePrisma({ updateCount: 0 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect(mockInfo).not.toHaveBeenCalled();
    });
  });

  it('swallows a failure — but LOGS it, so the miss is not silent', async () => {
    // Non-fatal by design: failing the caller's whole deletion because the
    // derived-memory cleanup stumbled is a worse outcome than a logged miss.
    // The log is the entire difference between "handled" and "swallowed" —
    // without asserting it, an empty catch block would pass this test.
    const { prisma } = makePrisma();
    (prisma.memory.updateMany as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db down'));

    await expect(
      propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), ['m1'])
    ).resolves.toBeUndefined();

    expect(mockError).toHaveBeenCalledTimes(1);
    expect(mockError.mock.calls[0][0]).toMatchObject({ err: expect.any(Error) });
  });

  describe('a scoped deletion', () => {
    const scope = { personalityId: 'personality-1', personaId: 'persona-1' };
    const base = { messageIds: { hasSome: ['m1'] }, visibility: 'normal' };

    it('narrows both the write and the pinned count to the scope', async () => {
      const { prisma, updateMany, count } = makePrisma();

      await propagateDeletionToMemories(
        prisma,
        pendingsLeft('no pending rows in this test'),
        ['m1'],
        scope
      );

      expect(updateMany.mock.calls[0][0].where).toEqual({ ...base, isLocked: false, ...scope });
      expect(count).toHaveBeenCalledWith({ where: { ...base, isLocked: true, ...scope } });
    });

    it('adds no persona filter for an empty persona id', async () => {
      const { prisma, updateMany } = makePrisma();

      await propagateDeletionToMemories(
        prisma,
        pendingsLeft('no pending rows in this test'),
        ['m1'],
        { ...scope, personaId: '' }
      );

      expect(updateMany.mock.calls[0][0].where).toEqual({
        ...base,
        isLocked: false,
        personalityId: 'personality-1',
      });
    });
  });

  describe('pinned chunk groups', () => {
    it('leaves every chunk of a pinned group out of the write', async () => {
      const { prisma, updateMany, findMany } = makePrisma();
      findMany.mockResolvedValue([{ chunkGroupId: 'g1' }]);

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect(updateMany.mock.calls[0][0].where.AND).toEqual([
        { OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: ['g1'] } }] },
      ]);
    });

    it('adds no filter when nothing is pinned', async () => {
      const { prisma, updateMany } = makePrisma();

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect(updateMany.mock.calls[0][0].where).not.toHaveProperty('AND');
    });
  });

  describe('the fact-layer cascade', () => {
    it('runs the fact cascade when memories were retired', async () => {
      const { prisma, $executeRaw } = makePrisma({ updateCount: 2 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect($executeRaw).toHaveBeenCalledTimes(1);
    });

    it('skips the fact cascade when the deletion touched no memories', async () => {
      // Most turns produce no memory; a fact sweep per no-op deletion would be
      // pure overhead on the message-delete sync path.
      const { prisma, $executeRaw } = makePrisma({ updateCount: 0 });

      await propagateDeletionToMemories(prisma, pendingsLeft('no pending rows in this test'), [
        'm1',
      ]);

      expect($executeRaw).not.toHaveBeenCalled();
    });
  });
});

describe('propagateDeletionToFacts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports retired and curation-retained counts when the cascade fired', async () => {
    const { prisma } = makePrisma({ factsRetired: 3, curationRetained: 2 });

    await propagateDeletionToFacts(prisma);

    expect(mockInfo).toHaveBeenCalledTimes(1);
    expect(mockInfo.mock.calls[0][0]).toMatchObject({ factsRetired: 3, curationRetained: 2 });
  });

  it('stays quiet — and skips the retained count — when nothing was retired', async () => {
    // Curation-retained rows persist across invocations; counting and logging
    // them on every no-op sweep would repeat the same warning forever.
    const { prisma, $queryRaw } = makePrisma({ factsRetired: 0 });

    await propagateDeletionToFacts(prisma);

    expect(mockInfo).not.toHaveBeenCalled();
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('swallows a failure — but LOGS it, so the miss is not silent', async () => {
    const { prisma, $executeRaw } = makePrisma();
    $executeRaw.mockRejectedValue(new Error('db down'));

    await expect(propagateDeletionToFacts(prisma)).resolves.toBeUndefined();

    expect(mockError).toHaveBeenCalledTimes(1);
    expect(mockError.mock.calls[0][0]).toMatchObject({ err: expect.any(Error) });
  });

  describe('SQL shape', () => {
    it("the fact cascade's predicate honors the curation carve-outs", async () => {
      // These carve-outs are the documented contract — user curation outranks
      // the cascade — and they are invisible in the return value.
      const { prisma, $executeRaw } = makePrisma();

      await propagateDeletionToFacts(prisma);

      const [sql] = $executeRaw.mock.calls[0] as unknown[];
      const sqlText = Array.isArray(sql) ? sql.join('?') : String(sql);

      expect(sqlText).toContain('memory_facts');
      expect(sqlText).toContain('is_locked = false');
      expect(sqlText).toContain("tier <> 'corrected'");
      expect(sqlText).toContain('source_memory_ids');
    });

    it('the curation-retained count uses the locked-or-corrected predicate', async () => {
      const { prisma, $queryRaw } = makePrisma({ factsRetired: 3 });

      await propagateDeletionToFacts(prisma);

      const [sql] = $queryRaw.mock.calls[0] as unknown[];
      const sqlText = Array.isArray(sql) ? sql.join('?') : String(sql);

      expect(sqlText).toContain('COUNT(*)');
      expect(sqlText).toContain("is_locked = true OR tier = 'corrected'");
    });

    it('counts retained facts by the same deleted-source predicate as the sweep', async () => {
      const { prisma, $executeRaw, $queryRaw } = makePrisma({ factsRetired: 3 });

      await propagateDeletionToFacts(prisma);

      const predicate =
        "memory_facts.source_memory_ids && (SELECT COALESCE(array_agg(id::text), '{}') FROM memories WHERE visibility = 'deleted')";
      for (const query of [$executeRaw, $queryRaw]) {
        const [sql] = query.mock.calls[0] as unknown[];
        expect((sql as string[]).join('?')).toContain(predicate);
      }
    });
  });
});
