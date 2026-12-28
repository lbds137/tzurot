import { beforeEach, describe, it, expect, vi } from 'vitest';

const mockWarn = vi.hoisted(() => vi.fn());

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
    }),
  };
});

vi.mock('./utils/syncValidation.js', () => ({
  assertValidTableName: vi.fn(),
  assertValidColumnName: vi.fn(),
}));

import { assertValidColumnName } from './utils/syncValidation.js';
import {
  buildRowMap,
  compareTimestamps,
  fetchAllRows,
  resolveVectorSyncColumns,
  upsertRow,
  MEMORIES_SYNC_COLUMNS,
  MEMORY_FACTS_SYNC_COLUMNS,
  VECTOR_SYNC_TABLES,
  type SyncExecutor,
} from './SyncUpsertBuilder.js';
import { SYNC_CONFIG, type TableSyncConfig } from './config/syncTables.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

describe('SyncUpsertBuilder', () => {
  describe('buildRowMap', () => {
    it('should build map from rows with single PK', () => {
      const rows = [
        { id: 'a', name: 'Alice' },
        { id: 'b', name: 'Bob' },
      ];
      const map = buildRowMap(rows, 'id');
      expect(map.size).toBe(2);
      expect(map.get('a')).toEqual({ id: 'a', name: 'Alice' });
      expect(map.get('b')).toEqual({ id: 'b', name: 'Bob' });
    });

    it('should build map from rows with composite PK', () => {
      const rows = [
        { userId: 'u1', guildId: 'g1', role: 'admin' },
        { userId: 'u1', guildId: 'g2', role: 'member' },
      ];
      const map = buildRowMap(rows, ['userId', 'guildId']);
      expect(map.size).toBe(2);
      expect(map.get('u1|g1')).toEqual({ userId: 'u1', guildId: 'g1', role: 'admin' });
      expect(map.get('u1|g2')).toEqual({ userId: 'u1', guildId: 'g2', role: 'member' });
    });

    it('should handle empty rows array', () => {
      const map = buildRowMap([], 'id');
      expect(map.size).toBe(0);
    });

    it('should overwrite duplicate keys (last wins)', () => {
      const rows = [
        { id: 'a', value: 1 },
        { id: 'a', value: 2 },
      ];
      const map = buildRowMap(rows, 'id');
      expect(map.size).toBe(1);
      expect(map.get('a')).toEqual({ id: 'a', value: 2 });
    });
  });

  describe('compareTimestamps', () => {
    const now = new Date('2025-01-20T12:00:00Z');
    const earlier = new Date('2025-01-19T12:00:00Z');
    const config = {
      pk: 'id',
      uuidColumns: ['id'] as readonly string[],
      updatedAt: 'updatedAt',
      createdAt: 'createdAt',
    } as unknown as (typeof SYNC_CONFIG)[keyof typeof SYNC_CONFIG];

    it('should return dev-newer when dev has later timestamp', () => {
      const devRow = { updatedAt: now };
      const prodRow = { updatedAt: earlier };
      expect(compareTimestamps(devRow, prodRow, config)).toBe('dev-newer');
    });

    it('should return prod-newer when prod has later timestamp', () => {
      const devRow = { updatedAt: earlier };
      const prodRow = { updatedAt: now };
      expect(compareTimestamps(devRow, prodRow, config)).toBe('prod-newer');
    });

    it('should return same when timestamps are equal', () => {
      const devRow = { updatedAt: now };
      const prodRow = { updatedAt: new Date(now.getTime()) };
      expect(compareTimestamps(devRow, prodRow, config)).toBe('same');
    });

    it('should return same when timestamp field is undefined', () => {
      const configNoTimestamp = {
        pk: 'id',
        uuidColumns: ['id'] as readonly string[],
      } as unknown as (typeof SYNC_CONFIG)[keyof typeof SYNC_CONFIG];
      const devRow = { createdAt: now };
      const prodRow = { createdAt: earlier };
      expect(compareTimestamps(devRow, prodRow, configNoTimestamp)).toBe('same');
    });

    it('should return same when timestamps are not Date objects', () => {
      const devRow = { updatedAt: '2025-01-20' };
      const prodRow = { updatedAt: '2025-01-19' };
      expect(compareTimestamps(devRow, prodRow, config)).toBe('same');
    });
  });
});

describe('resolveVectorSyncColumns — skew tolerance', () => {
  const clientWith = (cols: string[]) =>
    ({
      $queryRawUnsafe: vi.fn().mockResolvedValue(cols.map(c => ({ column_name: c }))),
    }) as unknown as PrismaClient;

  it('returns the full canonical list when both sides match', async () => {
    const all = [...MEMORIES_SYNC_COLUMNS];
    const result = await resolveVectorSyncColumns(clientWith(all), clientWith(all), 'memories');
    expect(result).toEqual(all);
  });

  it('drops columns missing on either side (soak window) instead of failing', async () => {
    mockWarn.mockClear();
    const all = [...MEMORIES_SYNC_COLUMNS];
    const prodMissingNew = all.filter(c => c !== 'pool' && c !== 'is_fiction');
    const result = await resolveVectorSyncColumns(
      clientWith(all),
      clientWith(prodMissingNew),
      'memories'
    );
    expect(result).not.toContain('pool');
    expect(result).not.toContain('is_fiction');
    expect(result).toContain('visibility');
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        tableName: 'memories',
        skipped: expect.arrayContaining(['pool', 'is_fiction']),
      }),
      expect.stringContaining('not copied later by themselves')
    );
  });

  it('resolves memory_facts against its own canonical list', async () => {
    const all = [...MEMORY_FACTS_SYNC_COLUMNS];
    const result = await resolveVectorSyncColumns(clientWith(all), clientWith(all), 'memory_facts');
    expect(result).toEqual(all);
    expect(result).toContain('superseded_by_id');
  });
});

describe('vector-table upserts — the ::vector cast crosses the SQL seam', () => {
  const capturingClient = (): { client: SyncExecutor; queries: string[] } => {
    const queries: string[] = [];
    const client = {
      $executeRawUnsafe: vi.fn(async (q: string) => {
        queries.push(q);
        return 1;
      }),
      $queryRawUnsafe: vi.fn(async () => []),
    } as unknown as SyncExecutor;
    return { queries, client };
  };

  it.each(Object.keys(VECTOR_SYNC_TABLES))(
    '%s: embedding param is cast ::vector, others are not',
    async tableName => {
      const { client, queries } = capturingClient();
      await upsertRow({
        client,
        tableName,
        row: { id: 'x', embedding: '[0.1,0.2]', statement: 's' },
        pkField: 'id',
        uuidColumns: ['id'],
      });
      expect(queries).toHaveLength(1);
      expect(queries[0]).toMatch(/\$2::vector/); // embedding is the 2nd column
      expect(queries[0]).toMatch(/\$1::uuid/);
      expect(queries[0]).not.toMatch(/\$3::vector/);
    }
  );

  it('non-vector tables never get a ::vector cast even with an embedding-named column', async () => {
    const { client, queries } = capturingClient();
    await upsertRow({
      client,
      tableName: 'users',
      row: { id: 'x', embedding: 'not-a-vector-table' },
      pkField: 'id',
      uuidColumns: ['id'],
    });
    expect(queries[0]).not.toContain('::vector');
  });
});

describe('MEM-ARCH-028: memories retrieval-signal columns never cross the sync', () => {
  const capturingClient = (): { client: SyncExecutor; queries: string[] } => {
    const queries: string[] = [];
    const client = {
      $executeRawUnsafe: vi.fn(async (q: string) => {
        queries.push(q);
        return 1;
      }),
      $queryRawUnsafe: vi.fn(async () => []),
    } as unknown as SyncExecutor;
    return { queries, client };
  };

  it('the memories upsert SQL omits last_retrieved_at and retrieval_count', async () => {
    const memoriesConfig: TableSyncConfig = SYNC_CONFIG.memories;
    const { client, queries } = capturingClient();

    await upsertRow({
      client,
      tableName: 'memories',
      row: {
        id: 'x',
        content: 'hello',
        last_retrieved_at: new Date('2026-01-01T00:00:00Z'),
        retrieval_count: 7,
      },
      pkField: memoriesConfig.pk,
      uuidColumns: memoriesConfig.uuidColumns,
      timestampColumns: memoriesConfig.timestampColumns,
      excludeColumns: memoriesConfig.excludeColumns ?? [],
      keepNonNullColumns: memoriesConfig.keepNonNullColumns ?? [],
    });

    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain('last_retrieved_at');
    expect(queries[0]).not.toContain('retrieval_count');
    // The columns that DO belong in the sync stay present, confirming the
    // exclusion is scoped to the two retrieval-signal columns rather than
    // accidentally dropping the whole row.
    expect(queries[0]).toContain('content');
  });

  it('the memories config excludes exactly the retrieval-signal columns', () => {
    expect(SYNC_CONFIG.memories.excludeColumns).toEqual(['last_retrieved_at', 'retrieval_count']);
  });
});

describe('keepNonNullColumns — preserve existing non-null value on conflict', () => {
  const capturingClient = (): { client: SyncExecutor; queries: string[] } => {
    const queries: string[] = [];
    const client = {
      $executeRawUnsafe: vi.fn(async (q: string) => {
        queries.push(q);
        return 1;
      }),
      $queryRawUnsafe: vi.fn(async () => []),
    } as unknown as SyncExecutor;
    return { queries, client };
  };

  it('uses COALESCE in DO UPDATE SET for listed columns and EXCLUDED for unlisted columns', async () => {
    const memoriesConfig: TableSyncConfig = SYNC_CONFIG.memories;
    expect(memoriesConfig.keepNonNullColumns).toEqual(['thinking_content', 'facts_extracted_at']);

    const { client, queries } = capturingClient();
    await upsertRow({
      client,
      tableName: 'memories',
      row: {
        id: 'x',
        content: 'updated memory text',
        thinking_content: null,
        facts_extracted_at: null,
      },
      pkField: memoriesConfig.pk,
      uuidColumns: memoriesConfig.uuidColumns,
      timestampColumns: memoriesConfig.timestampColumns,
      excludeColumns: memoriesConfig.excludeColumns ?? [],
      keepNonNullColumns: memoriesConfig.keepNonNullColumns ?? [],
    });

    expect(queries).toHaveLength(1);
    const [, updateSetSection] = queries[0].split('DO UPDATE SET');
    expect(updateSetSection).toContain(
      '"thinking_content" = COALESCE(EXCLUDED."thinking_content", "memories"."thinking_content")'
    );
    expect(updateSetSection).toContain(
      '"facts_extracted_at" = COALESCE(EXCLUDED."facts_extracted_at", "memories"."facts_extracted_at")'
    );
    expect(updateSetSection).toContain('"content" = EXCLUDED."content"');
    expect(updateSetSection).not.toContain('COALESCE(EXCLUDED."content"');
    expect(updateSetSection).toContain('"id" = EXCLUDED."id"');
    expect(updateSetSection).not.toContain('COALESCE(EXCLUDED."id"');
  });

  it('builds the old SQL unchanged for a table config without keepNonNullColumns', async () => {
    const personasConfig: TableSyncConfig = SYNC_CONFIG.personas;
    expect(personasConfig.keepNonNullColumns).toBeUndefined();

    const { client, queries } = capturingClient();
    await upsertRow({
      client,
      tableName: 'personas',
      row: {
        id: 'x',
        name: 'Alice',
      },
      pkField: personasConfig.pk,
      uuidColumns: personasConfig.uuidColumns,
      timestampColumns: personasConfig.timestampColumns,
      excludeColumns: personasConfig.excludeColumns ?? [],
      keepNonNullColumns: personasConfig.keepNonNullColumns ?? [],
    });

    expect(queries).toHaveLength(1);
    const [, updateSetSection] = queries[0].split('DO UPDATE SET');
    expect(updateSetSection?.trim()).toBe('"id" = EXCLUDED."id", "name" = EXCLUDED."name"');
    expect(queries[0]).not.toContain('COALESCE');
  });
});

describe('fetchAllRows — non-vector resolvedColumns', () => {
  beforeEach(() => {
    vi.mocked(assertValidColumnName).mockClear();
  });

  it('uses SELECT * when resolvedColumns is omitted', async () => {
    const client = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;

    await fetchAllRows(client, 'users');
    expect(client.$queryRawUnsafe).toHaveBeenCalledWith('SELECT * FROM "users"');
  });

  it('validates and double-quotes each resolved column for non-vector tables', async () => {
    const client = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;

    await fetchAllRows(client, 'users', ['id', 'username']);
    expect(assertValidColumnName).toHaveBeenCalledWith('id');
    expect(assertValidColumnName).toHaveBeenCalledWith('username');
    expect(client.$queryRawUnsafe).toHaveBeenCalledWith('SELECT "id", "username" FROM "users"');
  });

  it('throws when resolvedColumns is empty for a non-vector table', async () => {
    const client = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;

    await expect(fetchAllRows(client, 'users', [])).rejects.toThrow(/zero resolved columns/);
  });
});
