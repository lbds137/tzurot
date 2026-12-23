import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LocalEmbeddingService } from '@tzurot/embeddings';
import { FactStore } from './FactStore.js';
import type { NewFact } from './factSupersessionWrite.js';
import {
  EPISODE_FACT_MATCH_THRESHOLD,
  SUPERSESSION_CHAIN_MAX_DEPTH,
} from '../episodeSupersession.js';
import { EPISODE_SUPERSESSION_QUERY_CAP } from './episodeSupersessionQuery.js';
import { generateMemoryFactUuid } from '@tzurot/common-types/utils/deterministicUuid';

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

const PERSONALITY = '4f9b0f66-0000-4000-8000-0000000000aa';
const PERSONA = '4f9b0f66-0000-4000-8000-0000000000bb';

function makeEmbeddingService(ready = true, dims = 384): LocalEmbeddingService {
  return {
    isServiceReady: vi.fn().mockReturnValue(ready),
    getEmbedding: vi.fn().mockResolvedValue(new Float32Array(dims).fill(0.1)),
  } as unknown as LocalEmbeddingService;
}

interface PrismaMocks {
  prisma: PrismaClient;
  findManyMock: ReturnType<typeof vi.fn>;
  updateManyMock: ReturnType<typeof vi.fn>;
  transactionMock: ReturnType<typeof vi.fn>;
  executeRawMock: ReturnType<typeof vi.fn>;
}

function makePrisma(findManyRows: unknown[] = []): PrismaMocks {
  const findManyMock = vi.fn().mockResolvedValue(findManyRows);
  const updateManyMock = vi.fn().mockResolvedValue({ count: 1 });
  const executeRawMock = vi.fn().mockResolvedValue(1);
  // Runs the interactive-transaction callback against the same mocked client.
  const transactionMock = vi.fn();
  const findUniqueMock = vi.fn().mockResolvedValue({ forgotten: false, sourceMemoryIds: [] });
  const prisma = {
    memoryFact: { findMany: findManyMock, updateMany: updateManyMock, findUnique: findUniqueMock },
    $executeRaw: executeRawMock,
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: transactionMock,
  } as unknown as PrismaClient;
  transactionMock.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
  return {
    prisma,
    findManyMock,
    updateManyMock,
    transactionMock,
    executeRawMock,
  };
}

const baseFact: NewFact = {
  personalityId: PERSONALITY,
  personaId: PERSONA,
  statement: "Alice's cat is named Miso",
  entityTags: ['user:alice', 'pet:miso'],
  salience: 0.7,
  isFiction: false,
  sourceMemoryIds: ['4f9b0f66-0000-4000-8000-000000000001'],
  extractionJobId: 'job-1',
  validFrom: new Date('2026-05-20T00:00:00.000Z'),
};

describe('FactStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-06T12:00:00.000Z'));
    mockLoggerWarn.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('getRecentActiveFacts', () => {
    it('queries only active, visible, non-forgotten facts in scope', async () => {
      const m = makePrisma([]);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      await store.getRecentActiveFacts(PERSONALITY, PERSONA, 1500);

      expect(m.findManyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            personalityId: PERSONALITY,
            personaId: PERSONA,
            supersededAt: null,
            forgotten: false,
            visibility: 'normal',
          },
          orderBy: { validFrom: 'desc' },
          take: 100,
        })
      );
    });

    it('trims the list to the token budget', async () => {
      const rows = Array.from({ length: 50 }, (_, i) => ({
        id: `fact-${i}`,
        statement: 'a fairly ordinary statement about someone with several words in it',
        entityTags: [],
      }));
      const m = makePrisma(rows);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      const result = await store.getRecentActiveFacts(PERSONALITY, PERSONA, 100);

      expect(result.length).toBeGreaterThan(0);
      expect(result.length).toBeLessThan(50);
    });
  });

  describe('writeFactWithSupersessions', () => {
    it('writes the fact and marks supersessions in ONE transaction', async () => {
      const targetId = '4f9b0f66-0000-4000-8000-000000000002';
      const m = makePrisma([
        {
          id: targetId,
          validFrom: new Date('2026-01-01T00:00:00.000Z'),
          isLocked: false,
          tier: 'observed',
        },
      ]);
      const store = new FactStore(m.prisma, makeEmbeddingService());
      const supersededIds = [targetId];

      const embedding = await store.embedStatement(baseFact.statement);
      const id = await store.writeFactWithSupersessions(baseFact, supersededIds, embedding);

      // Upsert and supersession mark run inside a single interactive transaction.
      expect(m.transactionMock).toHaveBeenCalledTimes(1);
      expect(m.executeRawMock).toHaveBeenCalledTimes(1);

      // The supersession arm: only still-active, UNLOCKED, non-forgotten rows,
      // stamped with the new id. The lock/forgotten predicates are the
      // defense-in-depth guard — extraction must never auto-supersede a
      // user-locked or forgotten fact even if caller pre-filtering regresses.
      expect(m.updateManyMock).toHaveBeenCalledWith({
        where: {
          id: { in: supersededIds, not: id },
          supersededAt: null,
          isLocked: false,
          forgotten: false,
          tier: { not: 'corrected' },
          validFrom: { lte: baseFact.validFrom },
        },
        data: { supersededAt: new Date('2026-07-06T12:00:00.000Z'), supersededById: id },
      });

      // Deterministic id: same scope + statement → same UUID.
      expect(id).toBe(generateMemoryFactUuid(PERSONALITY, PERSONA, baseFact.statement));
    });

    it('embedStatement enforces the 384-dim invariant', async () => {
      const m = makePrisma();
      const store = new FactStore(m.prisma, makeEmbeddingService(true, 128));

      await expect(store.embedStatement('x')).rejects.toThrow(/Invalid embedding dimensions/);
      expect(m.transactionMock).not.toHaveBeenCalled();
    });

    it('embedStatement refuses when the embedding service is not ready', async () => {
      const m = makePrisma();
      const store = new FactStore(m.prisma, makeEmbeddingService(false));

      await expect(store.embedStatement('x')).rejects.toThrow(/not ready/);
    });
  });

  describe('findSimilarActiveFacts', () => {
    it('sets exact-recall ivfflat.probes in the same transaction, before the vector query', async () => {
      const executeRawMock = vi.fn().mockResolvedValue(1);
      const queryRawMock = vi.fn().mockResolvedValue([]);
      const transactionMock = vi.fn((ops: unknown[]) => Promise.all(ops));
      const prisma = {
        $executeRaw: executeRawMock,
        $queryRaw: queryRawMock,
        $transaction: transactionMock,
      } as unknown as PrismaClient;
      const store = new FactStore(prisma, makeEmbeddingService());

      await store.findSimilarActiveFacts(new Array(384).fill(0.1), PERSONALITY, PERSONA);

      expect(executeRawMock).toHaveBeenCalledTimes(1);
      const [strings] = executeRawMock.mock.calls[0] as [string[]];
      expect(strings.join('')).toContain("set_config('ivfflat.probes'");
      expect(transactionMock).toHaveBeenCalledTimes(1);
      expect(transactionMock.mock.calls[0][0]).toHaveLength(2);
      expect(queryRawMock).toHaveBeenCalledTimes(1);
      expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(
        queryRawMock.mock.invocationCallOrder[0]
      );
    });
  });

  describe('findActiveFactsBySourceMemoryIds', () => {
    it('caps the row count with a LIMIT clause of exactly 200', async () => {
      const m = makePrisma();
      const store = new FactStore(m.prisma, makeEmbeddingService());

      await store.findActiveFactsBySourceMemoryIds(['mem-1', 'mem-2'], PERSONALITY);

      const queryRawMock = m.prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
      expect(queryRawMock).toHaveBeenCalledTimes(1);
      const [strings, ...values] = queryRawMock.mock.calls[0] as [
        TemplateStringsArray,
        ...unknown[],
      ];
      const joined = strings.join(' ');
      expect(joined).toContain('LIMIT');
      expect(values).toContain(200);

      // A cap hit must keep the most salient rows, not an arbitrary DB-order
      // slice — so ORDER BY salience DESC must run BEFORE the LIMIT clause.
      const orderByIndex = joined.indexOf('ORDER BY salience DESC');
      const limitIndex = joined.indexOf('LIMIT');
      expect(orderByIndex).toBeGreaterThanOrEqual(0);
      expect(orderByIndex).toBeLessThan(limitIndex);
    });
  });

  describe('findEpisodeSupersessions', () => {
    const MEM_1 = '4f9b0f66-0000-4000-8000-000000000001';

    it('returns [] immediately without querying when memoryIds is empty', async () => {
      const m = makePrisma();
      const store = new FactStore(m.prisma, makeEmbeddingService());

      const result = await store.findEpisodeSupersessions([], PERSONA, PERSONALITY);

      expect(result).toEqual([]);
      expect(m.prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('sends persona UUID, personality UUID, default matchThreshold, depth cap, and cycle guard to $queryRaw', async () => {
      const m = makePrisma();
      const queryRawMock = m.prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
      queryRawMock.mockResolvedValue([
        {
          memory_id: MEM_1,
          match_similarity: 0.72,
          effective_status: 'superseded',
          replacement_id: 'fact-active-1',
          replacement_statement: '{user} quit Monster energy drinks',
          replacement_personality_id: PERSONALITY,
          replacement_personality_name: 'Nova',
        },
      ]);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      const result = await store.findEpisodeSupersessions([MEM_1], PERSONA, PERSONALITY);

      expect(queryRawMock).toHaveBeenCalledTimes(1);
      const sqlArg = queryRawMock.mock.calls[0][0] as { strings: string[]; values: unknown[] };
      const joinedSql = sqlArg.strings.join(' ');
      const matchedFactsSql = joinedSql.slice(0, joinedSql.indexOf('walk AS ('));
      expect(joinedSql).toContain('WITH RECURSIVE matched_facts AS');
      expect(matchedFactsSql).toContain('f.persona_id =');
      expect(matchedFactsSql).not.toContain('IS NOT DISTINCT FROM');
      expect(joinedSql).toContain('NOT (w.next_id = ANY(w.path))');
      expect(joinedSql).toContain('is_active_replacement');
      expect(joinedSql).toContain('t.curr_persona_id IS NOT DISTINCT FROM mf.root_persona_id');
      expect(joinedSql).toContain('COALESCE(t.curr_forgotten, false)');
      expect(sqlArg.values).toContain(PERSONA);
      expect(sqlArg.values).toContain(PERSONALITY);
      expect(sqlArg.values).toContain(EPISODE_FACT_MATCH_THRESHOLD);
      expect(sqlArg.values).toContain(SUPERSESSION_CHAIN_MAX_DEPTH);
      expect(sqlArg.values).toContain(EPISODE_SUPERSESSION_QUERY_CAP + 1);

      expect(result).toEqual([
        {
          memoryId: MEM_1,
          status: 'superseded',
          matchSimilarity: 0.72,
          activeReplacement: {
            id: 'fact-active-1',
            statement: '{user} quit Monster energy drinks',
            personalityId: PERSONALITY,
            personalityName: 'Nova',
          },
        },
      ]);
    });

    it('supports null personaId and null personalityId (shared LTM) with custom matchThreshold', async () => {
      const m = makePrisma();
      const queryRawMock = m.prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
      queryRawMock.mockResolvedValue([]);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      await store.findEpisodeSupersessions([MEM_1], null, null, 0.65);

      const sqlArg = queryRawMock.mock.calls[0][0] as { strings: string[]; values: unknown[] };
      const joinedSql = sqlArg.strings.join(' ');
      const matchedFactsSql = joinedSql.slice(0, joinedSql.indexOf('walk AS ('));
      expect(matchedFactsSql).toContain('f.persona_id IS NULL');
      expect(matchedFactsSql).not.toContain('IS NOT DISTINCT FROM');
      expect(sqlArg.values).toContain(null);
      expect(sqlArg.values).toContain(0.65);
    });

    it('maps forgotten-terminal rows to status forgotten and dangling/cycle/deleted terminals to superseded with null replacement', async () => {
      const m = makePrisma();
      const queryRawMock = m.prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
      queryRawMock.mockResolvedValue([
        {
          memory_id: MEM_1,
          match_similarity: 0.8,
          effective_status: 'forgotten',
          replacement_id: null,
          replacement_statement: null,
          replacement_personality_id: null,
          replacement_personality_name: null,
        },
        {
          memory_id: '4f9b0f66-0000-4000-8000-000000000002',
          match_similarity: 0.66,
          effective_status: 'superseded',
          replacement_id: null,
          replacement_statement: null,
          replacement_personality_id: null,
          replacement_personality_name: null,
        },
      ]);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      const result = await store.findEpisodeSupersessions(
        [MEM_1, '4f9b0f66-0000-4000-8000-000000000002'],
        PERSONA,
        PERSONALITY
      );

      expect(result).toEqual([
        {
          memoryId: MEM_1,
          status: 'forgotten',
          matchSimilarity: 0.8,
          activeReplacement: null,
        },
        {
          memoryId: '4f9b0f66-0000-4000-8000-000000000002',
          status: 'superseded',
          matchSimilarity: 0.66,
          activeReplacement: null,
        },
      ]);
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('does not warn when the query returns exactly EPISODE_SUPERSESSION_QUERY_CAP rows', async () => {
      const m = makePrisma();
      const queryRawMock = m.prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
      const exactRows = Array.from({ length: EPISODE_SUPERSESSION_QUERY_CAP }, (_, i) => ({
        memory_id: MEM_1,
        match_similarity: 0.75,
        effective_status: 'superseded' as const,
        replacement_id: `fact-${i}`,
        replacement_statement: 'statement',
        replacement_personality_id: PERSONALITY,
        replacement_personality_name: 'Nova',
      }));
      queryRawMock.mockResolvedValue(exactRows);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      const result = await store.findEpisodeSupersessions([MEM_1], PERSONA, PERSONALITY);

      expect(result).toHaveLength(EPISODE_SUPERSESSION_QUERY_CAP);
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('logs a warning without PII and slices to CAP when the query returns EPISODE_SUPERSESSION_QUERY_CAP + 1 rows', async () => {
      const m = makePrisma();
      const queryRawMock = m.prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
      const overflowRows = Array.from({ length: EPISODE_SUPERSESSION_QUERY_CAP + 1 }, (_, i) => ({
        memory_id: MEM_1,
        match_similarity: 0.75,
        effective_status: 'superseded' as const,
        replacement_id: `fact-${i}`,
        replacement_statement: 'private user statement that must not be logged',
        replacement_personality_id: PERSONALITY,
        replacement_personality_name: 'Nova',
      }));
      queryRawMock.mockResolvedValue(overflowRows);
      const store = new FactStore(m.prisma, makeEmbeddingService());

      const result = await store.findEpisodeSupersessions([MEM_1], PERSONA, PERSONALITY);

      expect(result).toHaveLength(EPISODE_SUPERSESSION_QUERY_CAP);
      expect(result[EPISODE_SUPERSESSION_QUERY_CAP - 1]?.activeReplacement?.id).toBe(
        `fact-${EPISODE_SUPERSESSION_QUERY_CAP - 1}`
      );
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        {
          cap: EPISODE_SUPERSESSION_QUERY_CAP,
          memoryCount: 1,
          personalityId: PERSONALITY,
        },
        'Episode supersession query truncated at row cap'
      );
      const loggedPayload = JSON.stringify(mockLoggerWarn.mock.calls[0]);
      expect(loggedPayload).not.toContain('private user statement');
    });
  });
});
