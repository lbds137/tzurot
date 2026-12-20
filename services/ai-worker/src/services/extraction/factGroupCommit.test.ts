import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { generateMemoryFactUuid } from '@tzurot/common-types/utils/deterministicUuid';
import {
  buildFactUpsertSql,
  commitExtractionGroup,
  ConcurrentExtractionConflictError,
  type NewFact,
  type PreparedFact,
} from './factGroupCommit.js';

const PERSONALITY_ID = '00000000-0000-4000-8000-000000000001';
const PERSONA_ID = '00000000-0000-4000-8000-000000000002';
const EP1 = '00000000-0000-4000-8000-000000000101';
const EP2 = '00000000-0000-4000-8000-000000000102';
const OLD_FACT_ID = '00000000-0000-4000-8000-000000000201';
const NOW = new Date('2026-12-19T12:00:00Z');

function makeFact(overrides: Partial<NewFact> = {}): NewFact {
  return {
    personalityId: PERSONALITY_ID,
    personaId: PERSONA_ID,
    statement: 'The user plays cello',
    entityTags: ['user'],
    salience: 0.7,
    isFiction: false,
    sourceMemoryIds: [EP1],
    extractionJobId: 'job-1',
    validFrom: new Date('2026-12-19T10:00:00Z'),
    ...overrides,
  };
}

function makePrepared(overrides: Partial<PreparedFact> = {}): PreparedFact {
  return {
    fact: makeFact(),
    supersededIds: [],
    embedding: [0.1, 0.2, 0.3],
    ...overrides,
  };
}

function makeMockPrisma() {
  const tx = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn().mockResolvedValue(1),
    memoryFact: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
  } as unknown as PrismaClient;
  return { prisma, tx };
}

describe('buildFactUpsertSql', () => {
  it('builds a parameterized upsert preserving locked, forgotten, and corrected rows', () => {
    const sql = buildFactUpsertSql(OLD_FACT_ID, makeFact(), [0.25, 0.5], NOW);
    expect(sql.sql).toContain('INSERT INTO memory_facts');
    expect(sql.sql).toContain('ON CONFLICT (id) DO UPDATE SET');
    expect(sql.sql).toContain("'[0.25,0.5]'::vector");
    expect(sql.sql).toContain('AND memory_facts.forgotten = false');
    expect(sql.sql).toContain('AND memory_facts.is_locked = false');
    expect(sql.sql).toContain("AND memory_facts.tier != 'corrected'");
    expect(sql.values).toContain(OLD_FACT_ID);
    expect(sql.values).toContain('The user plays cello');
  });

  it('merges source_memory_ids on active conflict when mergeActiveSources is true', () => {
    const sql = buildFactUpsertSql(OLD_FACT_ID, makeFact(), [0.25, 0.5], NOW, {
      mergeActiveSources: true,
    });
    expect(sql.sql).toContain('memory_facts.source_memory_ids || EXCLUDED.source_memory_ids');
    expect(sql.sql).toContain('entity_tags = EXCLUDED.entity_tags');
    expect(sql.sql).toContain('memory_facts.forgotten = false');
    expect(sql.sql).toContain('memory_facts.is_locked = false');
    expect(sql.sql).toContain("memory_facts.tier != 'corrected'");
  });
});

describe('commitExtractionGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('short-circuits without opening a transaction when memoryIds is empty', async () => {
    const { prisma } = makeMockPrisma();
    const res = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [],
      facts: [makePrepared()],
      now: NOW,
    });
    expect(res).toEqual({ claimedCount: 0, writtenCount: 0 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stamps all episodes, upserts facts, and marks supersessions in one transaction', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw.mockResolvedValueOnce([{ id: EP1 }, { id: EP2 }]);

    const res = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [EP1, EP2],
      facts: [makePrepared({ supersededIds: [OLD_FACT_ID] })],
      now: NOW,
    });

    expect(res).toEqual({ claimedCount: 2, writtenCount: 1 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const expectedId = generateMemoryFactUuid(PERSONALITY_ID, PERSONA_ID, 'The user plays cello');
    expect(tx.memoryFact.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: [OLD_FACT_ID], not: expectedId },
        supersededAt: null,
        isLocked: false,
        forgotten: false,
        tier: { not: 'corrected' },
      },
      data: expect.objectContaining({ supersededAt: NOW }),
    });
  });

  it('never self-supersedes even if supersededIds includes the fact own deterministic id', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw.mockResolvedValueOnce([{ id: EP1 }]);
    const ownId = generateMemoryFactUuid(PERSONALITY_ID, PERSONA_ID, 'The user plays cello');

    await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [EP1],
      facts: [makePrepared({ supersededIds: [ownId] })],
      now: NOW,
    });

    expect(tx.memoryFact.updateMany).not.toHaveBeenCalled();
  });

  it('stamps episodes with 0 fact writes for zero-result groups', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw.mockResolvedValueOnce([{ id: EP1 }]);

    const res = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: null,
      memoryIds: [EP1],
      facts: [],
      now: NOW,
    });

    expect(res).toEqual({ claimedCount: 1, writtenCount: 0 });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.memoryFact.updateMany).not.toHaveBeenCalled();
  });

  it('returns { 0, 0 } without writing facts when all episodes were already claimed', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw.mockResolvedValueOnce([]);

    const res = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [EP1, EP2],
      facts: [makePrepared()],
      now: NOW,
    });

    expect(res).toEqual({ claimedCount: 0, writtenCount: 0 });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('throws ConcurrentExtractionConflictError when only a strict subset is claimed', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw.mockResolvedValueOnce([{ id: EP1 }]);

    const err = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [EP1, EP2],
      facts: [makePrepared()],
      now: NOW,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConcurrentExtractionConflictError);
    expect((err as ConcurrentExtractionConflictError).requestedIds).toEqual([EP1, EP2]);
    expect((err as ConcurrentExtractionConflictError).claimedIds).toEqual([EP1]);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('reports actual affected-row count as writtenCount when an upsert is a conflict no-op', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw.mockResolvedValueOnce([{ id: EP1 }]);
    tx.$executeRaw.mockResolvedValueOnce(0);

    const res = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [EP1],
      facts: [makePrepared()],
      now: NOW,
    });

    expect(res).toEqual({ claimedCount: 1, writtenCount: 0 });
  });

  it('replaces active observed facts, clears dangling superseded_by_id without reviving superseded rows, and re-stamps when forceReextract is true', async () => {
    const { prisma, tx } = makeMockPrisma();
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: OLD_FACT_ID }]) // prior group-exclusive observed facts
      .mockResolvedValueOnce([{ id: EP1 }]); // re-stamped memory

    const res = await commitExtractionGroup(prisma, {
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      memoryIds: [EP1],
      facts: [makePrepared()],
      forceReextract: true,
      now: NOW,
    });

    expect(res).toEqual({ claimedCount: 1, writtenCount: 1 });
    // 1 null dangling superseded_by_id + 1 delete old rows + 1 strip overlapping source_memory_ids + 1 upsert new fact
    expect(tx.$executeRaw).toHaveBeenCalledTimes(4);
    const selectTemplate = (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
    expect(selectTemplate).toContain('superseded_at IS NULL');
    expect(selectTemplate).toContain("visibility = 'normal'");
    const unwindTemplate = (tx.$executeRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
    expect(unwindTemplate).toContain('SET superseded_by_id = NULL');
    expect(unwindTemplate).not.toContain('superseded_at');
  });
});
