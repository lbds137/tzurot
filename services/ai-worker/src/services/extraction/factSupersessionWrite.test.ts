import { describe, it, expect, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  buildFactUpsertSql,
  isProtectedFromAutoSupersession,
  queryForgottenFacts,
  writePreparedFact,
  type NewFact,
  type PreparedFact,
} from './factSupersessionWrite.js';

const FACT_ID = '00000000-0000-4000-8000-000000000201';
const OTHER_ID = '00000000-0000-4000-8000-000000000202';
const PERSONALITY_ID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-19T12:00:00Z');
const EVIDENCE = new Date('2026-05-01T00:00:00Z');

function makeFact(overrides: Partial<NewFact> = {}): NewFact {
  return {
    personalityId: PERSONALITY_ID,
    personaId: '00000000-0000-4000-8000-000000000002',
    statement: 'The user plays cello',
    entityTags: ['user'],
    salience: 0.7,
    isFiction: false,
    sourceMemoryIds: ['ep-new'],
    extractionJobId: 'job-1',
    validFrom: EVIDENCE,
    ...overrides,
  };
}

function makePrepared(overrides: Partial<PreparedFact> = {}): PreparedFact {
  return {
    fact: makeFact(),
    supersededIds: [],
    protectedConflictIds: [],
    embedding: [0.1, 0.2],
    ...overrides,
  };
}

function conflict(id: string, validFrom: string, isLocked = false) {
  return { id, validFrom: new Date(validFrom), isLocked, tier: 'observed' };
}

function makeTx(options: {
  chainEnd?: string;
  forgotten?: boolean;
  rowDate?: string;
  conflicts?: ReturnType<typeof conflict>[];
  retired?: number;
}) {
  const mocks = {
    $queryRaw: vi
      .fn()
      .mockResolvedValue(
        options.chainEnd === undefined ? [] : [{ valid_from: new Date(options.chainEnd) }]
      ),
    $executeRaw: vi.fn().mockResolvedValue(1),
    memoryFact: {
      findUnique: vi.fn().mockResolvedValue({
        forgotten: options.forgotten ?? false,
        validFrom: options.rowDate === undefined ? EVIDENCE : new Date(options.rowDate),
        sourceMemoryIds: ['ep-old'],
      }),
      findMany: vi.fn().mockResolvedValue(options.conflicts ?? []),
      updateMany: vi.fn().mockResolvedValue({ count: options.retired ?? 1 }),
    },
  };
  return { tx: mocks as unknown as Prisma.TransactionClient, mocks };
}

const write = (tx: Prisma.TransactionClient, prepared: PreparedFact) =>
  writePreparedFact(tx, prepared, FACT_ID, NOW, { mergeActiveSources: false });

describe('buildFactUpsertSql', () => {
  it('builds a parameterized upsert preserving locked, forgotten, and corrected rows', () => {
    const sql = buildFactUpsertSql(FACT_ID, makeFact(), [0.25, 0.5], NOW);
    expect(sql.sql).toContain('INSERT INTO memory_facts');
    expect(sql.sql).toContain('ON CONFLICT (id) DO UPDATE SET');
    expect(sql.sql).toContain("'[0.25,0.5]'::vector");
    expect(sql.sql).toContain('AND memory_facts.forgotten = false');
    expect(sql.sql).toContain('AND memory_facts.is_locked = false');
    expect(sql.sql).toContain("AND memory_facts.tier != 'corrected'");
    expect(sql.values).toContain(FACT_ID);
    expect(sql.values).toContain('The user plays cello');
  });

  it('merges source_memory_ids on active conflict when mergeActiveSources is true', () => {
    const sql = buildFactUpsertSql(FACT_ID, makeFact(), [0.25, 0.5], NOW, {
      mergeActiveSources: true,
    });
    expect(sql.sql).toContain('memory_facts.source_memory_ids || EXCLUDED.source_memory_ids');
    expect(sql.sql).toContain('entity_tags = EXCLUDED.entity_tags');
    expect(sql.sql).toContain('memory_facts.forgotten = false');
    expect(sql.sql).toContain('memory_facts.is_locked = false');
    expect(sql.sql).toContain("memory_facts.tier != 'corrected'");
  });
});

describe('isProtectedFromAutoSupersession', () => {
  it('protects locked and corrected facts only', () => {
    expect(isProtectedFromAutoSupersession({ isLocked: true, tier: 'observed' })).toBe(true);
    expect(isProtectedFromAutoSupersession({ isLocked: false, tier: 'corrected' })).toBe(true);
    expect(isProtectedFromAutoSupersession({ isLocked: false, tier: 'observed' })).toBe(false);
  });
});

describe('writePreparedFact', () => {
  it('skips the upsert when the chain ends in newer evidence', async () => {
    const { tx, mocks } = makeTx({ chainEnd: '2026-09-01T00:00:00Z' });

    await expect(write(tx, makePrepared())).resolves.toEqual({ written: 0 });
    expect(mocks.$executeRaw).not.toHaveBeenCalled();
  });

  it('upserts when the chain end is not newer, a tie included', async () => {
    const { tx, mocks } = makeTx({ chainEnd: EVIDENCE.toISOString() });

    await expect(write(tx, makePrepared())).resolves.toEqual({ written: 1 });
    expect(mocks.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('retires a conflict with equal evidence, so the fact being written wins a tie', async () => {
    const { tx, mocks } = makeTx({ conflicts: [conflict(OTHER_ID, EVIDENCE.toISOString())] });

    await write(tx, makePrepared({ supersededIds: [OTHER_ID] }));

    expect(mocks.memoryFact.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { supersededAt: NOW, supersededById: FACT_ID } })
    );
    expect(mocks.memoryFact.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ supersededById: OTHER_ID }) })
    );
  });

  it('judges an older conflict against the row date when the row is newer than this episode', async () => {
    const rowDate = '2026-12-01T00:00:00Z';
    const { tx, mocks } = makeTx({
      rowDate,
      conflicts: [conflict(OTHER_ID, '2026-07-01T00:00:00Z')],
    });

    await write(tx, makePrepared({ supersededIds: [OTHER_ID] }));

    expect(mocks.memoryFact.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ validFrom: { lte: new Date(rowDate) } }),
        data: { supersededAt: NOW, supersededById: FACT_ID },
      })
    );
    const calls = mocks.memoryFact.updateMany.mock.calls;
    expect(calls.filter(([arg]) => arg.data.supersededById === FACT_ID)).toHaveLength(1);
    expect(calls.some(([arg]) => arg.data.supersededById === OTHER_ID)).toBe(false);
  });

  it('yields to the newest conflict, the lowest id breaking a tie', async () => {
    const { tx, mocks } = makeTx({
      conflicts: [
        conflict('c', '2026-07-01T00:00:00Z'),
        conflict('b', '2026-09-01T00:00:00Z', true),
        conflict('a', '2026-09-01T00:00:00Z', true),
      ],
    });

    await write(tx, makePrepared({ supersededIds: ['c'], protectedConflictIds: ['b', 'a'] }));

    expect(mocks.memoryFact.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.memoryFact.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { supersededAt: NOW, supersededById: 'a', updatedAt: NOW },
      })
    );
  });

  it('leaves the date alone when nothing was retired', async () => {
    const { tx, mocks } = makeTx({
      conflicts: [conflict(OTHER_ID, '2026-01-01T00:00:00Z')],
      retired: 0,
    });

    await write(tx, makePrepared({ supersededIds: [OTHER_ID] }));

    expect(mocks.memoryFact.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.memoryFact.updateMany.mock.calls.some(([arg]) => 'validFrom' in arg.data)).toBe(
      false
    );
  });

  it('retires nothing when the written row is forgotten', async () => {
    const { tx, mocks } = makeTx({ forgotten: true });

    await write(tx, makePrepared({ supersededIds: [OTHER_ID] }));

    expect(mocks.memoryFact.findMany).not.toHaveBeenCalled();
    expect(mocks.memoryFact.updateMany).not.toHaveBeenCalled();
  });
});

describe('queryForgottenFacts', () => {
  it('maps rows and passes the evidence time to the query', async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValue([{ id: OTHER_ID, entity_tags: ['user'], similarity: 0.9 }]);
    const prisma = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: queryRaw,
      $transaction: vi.fn((ops: unknown[]) => Promise.all(ops)),
    } as unknown as PrismaClient;

    const rows = await queryForgottenFacts(prisma, [0.1], PERSONALITY_ID, null, EVIDENCE);

    expect(rows).toEqual([{ id: OTHER_ID, entityTags: ['user'], similarity: 0.9 }]);
    expect((queryRaw.mock.calls[0][0] as Prisma.Sql).values).toContain(EVIDENCE);
  });
});
