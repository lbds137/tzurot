import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Prisma, type PrismaClient } from './prisma.js';
import { PGVECTOR_SEARCH } from '../constants/pgvector.js';
import { queryRawWithExactVectorSearch } from './vectorSearch.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../utils/logger.js', () => ({ createLogger: () => mockLogger }));

describe('queryRawWithExactVectorSearch', () => {
  it('runs set_config and the query in ONE transaction, in that order, and returns the rows', async () => {
    const SET_SENTINEL = { op: 'set' };
    const QUERY_SENTINEL = { op: 'query' };
    const rows = [{ id: 'a' }, { id: 'b' }];
    const prisma = {
      $executeRaw: vi.fn().mockReturnValue(SET_SENTINEL),
      $queryRaw: vi.fn().mockReturnValue(QUERY_SENTINEL),
      $transaction: vi.fn().mockResolvedValue([1, rows]),
    } as unknown as PrismaClient;
    const query = Prisma.sql`SELECT id FROM memories WHERE embedding <=> ${'[1,2]'}::vector`;

    const result = await queryRawWithExactVectorSearch<{ id: string }[]>(prisma, query);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith([SET_SENTINEL, QUERY_SENTINEL], {
      timeout: PGVECTOR_SEARCH.TRANSACTION_TIMEOUT_MS,
    });

    const [strings, ...values] = vi.mocked(prisma.$executeRaw).mock.calls[0] as unknown as [
      string[],
      ...unknown[],
    ];
    const joined = strings.join('?');
    expect(joined).toContain("set_config('ivfflat.probes'");
    expect(joined).toContain(', true)');
    expect(values).toEqual([String(PGVECTOR_SEARCH.IVFFLAT_PROBES)]);

    expect(prisma.$queryRaw).toHaveBeenCalledWith(query);
    expect(result).toBe(rows);
  });
});

type TransactionImpl = () => Promise<unknown>;

function makePrisma(transaction: TransactionImpl): PrismaClient {
  return {
    $executeRaw: vi.fn(() => ({ op: 'set' })),
    $queryRaw: vi.fn(() => ({ op: 'query' })),
    $transaction: vi.fn(transaction),
  } as unknown as PrismaClient;
}

function expiredAfterStart(): Error {
  return Object.assign(new Error('Transaction expired'), {
    code: 'P2028',
    meta: { operation: 'commit', timeout: 5000, timeTaken: 6023 },
  });
}

describe('queryRawWithExactVectorSearch timeout, retry and logging', () => {
  const query = Prisma.sql`SELECT id FROM memories WHERE embedding <=> ${'[1,2]'}::vector`;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries once after an expired transaction and returns the second attempt rows', async () => {
    const rows = [{ id: 'a' }];
    let calls = 0;
    const prisma = makePrisma(() => {
      calls++;
      return calls === 1 ? Promise.reject(expiredAfterStart()) : Promise.resolve([1, rows]);
    });

    const result = await queryRawWithExactVectorSearch<{ id: string }[]>(prisma, query);

    expect(result).toBe(rows);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    // Fresh promises are built for each attempt, not reused from the first.
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRaw).toHaveBeenCalledWith(query);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { durationMs: expect.any(Number), attempt: 1 },
      'Vector search transaction expired, retrying'
    );
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('passes the search timeout on every attempt', async () => {
    const prisma = makePrisma(() => Promise.resolve([1, []]));

    await queryRawWithExactVectorSearch(prisma, query);

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Array), {
      timeout: PGVECTOR_SEARCH.TRANSACTION_TIMEOUT_MS,
    });
  });

  it('rejects with the original error after the last attempt also expires', async () => {
    const err = expiredAfterStart();
    const prisma = makePrisma(() => Promise.reject(err));

    await expect(queryRawWithExactVectorSearch(prisma, query)).rejects.toBe(err);

    expect(prisma.$transaction).toHaveBeenCalledTimes(PGVECTOR_SEARCH.MAX_ATTEMPTS);
    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).toHaveBeenCalledWith(
      { err, durationMs: expect.any(Number), attempt: PGVECTOR_SEARCH.MAX_ATTEMPTS },
      'Vector search transaction expired on every attempt'
    );
  });

  it('does not retry a P2028 without timeTaken (transaction never started)', async () => {
    const err = Object.assign(new Error('Unable to start a transaction'), {
      code: 'P2028',
      meta: {},
    });
    const prisma = makePrisma(() => Promise.reject(err));

    await expect(queryRawWithExactVectorSearch(prisma, query)).rejects.toBe(err);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('logs a successful search at or over the slow threshold with its duration', async () => {
    const rows = [{ id: 'a' }];
    const prisma = makePrisma(() => {
      vi.advanceTimersByTime(PGVECTOR_SEARCH.SLOW_SEARCH_MS);
      return Promise.resolve([1, rows]);
    });

    const result = await queryRawWithExactVectorSearch<{ id: string }[]>(prisma, query);

    expect(result).toBe(rows);
    expect(mockLogger.info).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenCalledWith(
      { durationMs: PGVECTOR_SEARCH.SLOW_SEARCH_MS, attempt: 1 },
      'Slow vector search'
    );
  });

  it('logs nothing for a fast successful search', async () => {
    const prisma = makePrisma(() => Promise.resolve([1, []]));

    await queryRawWithExactVectorSearch(prisma, query);

    expect(mockLogger.info).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
  });
});
