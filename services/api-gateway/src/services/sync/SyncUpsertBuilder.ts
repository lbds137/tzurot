/**
 * Sync Upsert Builder
 *
 * Row-level operations for database synchronization:
 * - Fetching all rows from a table
 * - Building primary key maps for efficient lookup
 * - Upserting rows with type casting and deferred FK handling
 * - Comparing timestamps for last-write-wins conflict resolution
 *
 * Extracted from DatabaseSyncService to reduce file size.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { assertValidTableName, assertValidColumnName } from './utils/syncValidation.js';
import type { SYNC_CONFIG } from './config/syncTables.js';

/**
 * Every column of the memories table, explicitly enumerated because the
 * vector column needs a ::text cast (SELECT * can't express that). This list
 * previously rotted silently — columns added after it was written (visibility,
 * is_locked, type, chunk fields) were dropped from db-sync. The
 * syncValidation component guard now asserts this list matches the live
 * schema, so a new memories column fails the build until listed here.
 */
export const MEMORIES_SYNC_COLUMNS = [
  'id',
  'persona_id',
  'personality_id',
  'source_system',
  'content',
  'embedding',
  'is_summarized',
  'original_message_count',
  'summarized_at',
  'session_id',
  'canon_scope',
  'summary_type',
  'channel_id',
  'guild_id',
  'message_ids',
  'senders',
  'created_at',
  'updated_at',
  'legacy_shapes_user_id',
  'type',
  'is_locked',
  'visibility',
  'chunk_group_id',
  'chunk_index',
  'total_chunks',
  'pool',
  'canon_group_id',
  'is_fiction',
  'assistant_summary',
  'thinking_content',
  'summary_status',
  'summary_attempts',
  'summary_model',
  'summary_prompt_version',
  'source_content_hash',
  'summary_requested_at',
  'summary_completed_at',
  'summary_last_error',
  'last_retrieved_at',
  'retrieval_count',
  'facts_extracted_at',
] as const;

/** Every memory_facts column — same explicit-list contract (and the same
 * schema guard in syncValidation.component.test.ts) as MEMORIES_SYNC_COLUMNS. */
export const MEMORY_FACTS_SYNC_COLUMNS = [
  'id',
  'personality_id',
  'persona_id',
  'pool',
  'canon_group_id',
  'is_fiction',
  'visibility',
  'is_locked',
  'statement',
  'embedding',
  'entity_tags',
  'salience',
  'tier',
  'valid_from',
  'superseded_at',
  'superseded_by_id',
  'forgotten',
  'source_memory_ids',
  'extraction_job_id',
  'created_at',
  'updated_at',
] as const;

/**
 * Tables carrying a pgvector column. These can't use `SELECT *` (the vector
 * needs a ::text cast to survive Prisma deserialization) so each declares an
 * explicit column list, and their upserts cast the vector param back with
 * ::vector. Adding a vector table to sync = one entry here + a schema-guard
 * test; the fetch/upsert/skew machinery is shared.
 */
export const VECTOR_SYNC_TABLES: Record<
  string,
  { columns: readonly string[]; vectorColumn: string }
> = {
  memories: { columns: MEMORIES_SYNC_COLUMNS, vectorColumn: 'embedding' },
  memory_facts: { columns: MEMORY_FACTS_SYNC_COLUMNS, vectorColumn: 'embedding' },
};

const logger = createLogger('db-sync');

/**
 * Minimal structural shape of a Prisma raw-query executor. Accepts either
 * a full `PrismaClient` or a transaction-scoped client from
 * `$transaction(cb)` — both satisfy this interface. We intentionally use
 * an explicit interface rather than `Pick<PrismaClient, ...>` because
 * Prisma's transaction-client type (`Prisma.TransactionClient`) omits
 * methods like `$transaction` / `$connect` from its type, and
 * `Pick<PrismaClient, 'X' | 'Y'>` cannot be assigned from an object
 * missing other fields even if those fields aren't referenced. The
 * structural interface avoids that and eliminates the double-cast
 * callers would otherwise need. (See PR #826 R1.)
 */
export interface SyncExecutor {
  $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<number>;
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
}

/**
 * Options for upserting a row during sync
 */
export interface UpsertRowOptions {
  /** Prisma client or transaction client to use */
  client: SyncExecutor;
  /** Table name */
  tableName: string;
  /** Row data to upsert */
  row: unknown;
  /** Primary key field(s) */
  pkField: string | readonly string[];
  /** Columns that are UUID type (need ::uuid cast) */
  uuidColumns?: readonly string[];
  /** Columns that are timestamp type (need ::timestamptz cast) */
  timestampColumns?: readonly string[];
  /**
   * Columns to completely exclude from sync.
   * These columns are not copied, allowing different values per environment.
   */
  excludeColumns?: readonly string[];
  /**
   * On conflict, a column listed here keeps its existing value when the
   * incoming value is NULL. A listed column can never be cleared by sync;
   * only list a column that no feature sets back to NULL.
   */
  keepNonNullColumns?: readonly string[];
  // NOTE: `deferredFkColumns` was removed in the Ouroboros Insert refactor.
  // The previous two-pass approach (insert NULL, backfill in pass 2) is
  // replaced by single-pass insert with SET CONSTRAINTS <named list> DEFERRED
  // (SYNC_DEFERRED_CONSTRAINTS) at the transaction level. Real FK values go
  // in from the start; Postgres validates them at COMMIT when all circular
  // rows exist. See the DatabaseSyncService docstring for the full rationale.
}

/**
 * Resolve a vector table's sync column set for THIS run: the canonical list
 * intersected with the columns both databases actually have. Migration-soak
 * windows (a column added on dev but not yet released to prod, or dropped on
 * one side first) would otherwise break db-sync outright for the whole table;
 * with the intersection, sync keeps working and the skew is WARNed loudly —
 * the skipped columns simply don't mirror until both sides agree.
 */
export async function resolveVectorSyncColumns(
  devClient: PrismaClient,
  prodClient: PrismaClient,
  /** Must be a key of VECTOR_SYNC_TABLES (Record<string,…> erases that at the
   * type level); assertValidTableName + the registry lookup guard at runtime. */
  tableName: string
): Promise<readonly string[]> {
  // Defense-in-depth: validate before interpolating into the introspection query
  assertValidTableName(tableName);
  const registryEntry = VECTOR_SYNC_TABLES[tableName];
  if (registryEntry === undefined) {
    throw new Error(`${tableName} is not a vector sync table — use SELECT * via fetchAllRows`);
  }
  const canonical = registryEntry.columns;
  const fetchCols = async (client: PrismaClient): Promise<Set<string>> => {
    const rows = await client.$queryRawUnsafe<{ column_name: string }[]>(
      // table_schema='public' mirrors the sibling introspection in
      // syncValidation.ts. Redundant while we run one schema, but without it a
      // same-named table in another schema would silently widen this column set.
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = '${tableName}'`
    );
    return new Set(rows.map(r => r.column_name));
  };
  const [devCols, prodCols] = await Promise.all([fetchCols(devClient), fetchCols(prodClient)]);
  // Fail open: an empty introspection result means we couldn't determine the
  // schema (not that the table has zero columns) — use the canonical list
  // rather than emitting a zero-column SELECT.
  if (devCols.size === 0 || prodCols.size === 0) {
    logger.warn(
      { tableName, devColumns: devCols.size, prodColumns: prodCols.size },
      'schema introspection returned no columns — falling back to the canonical sync list'
    );
    return canonical;
  }
  const usable = canonical.filter(c => devCols.has(c) && prodCols.has(c));
  const skipped = canonical.filter(c => !devCols.has(c) || !prodCols.has(c));
  if (skipped.length > 0) {
    logger.warn(
      { tableName, skipped, usableCount: usable.length },
      'schema skew between environments — skipped columns omitted from this sync; values on rows synced during skew are not copied later by themselves once schemas match (re-edit or backfill is needed)'
    );
  }
  return usable;
}

/**
 * Fetch all rows from a table using raw SQL.
 * For vector tables, callers pass the run's resolved column set (see
 * resolveVectorSyncColumns) so both fetch AND the row-key-derived upsert
 * use columns that exist on BOTH databases.
 * For non-vector tables, `resolvedColumns` is passed only under an allowed
 * schema skew when the two sides differ — each name is validated and
 * double-quoted; omitting it keeps `SELECT *`.
 */
export async function fetchAllRows(
  client: PrismaClient,
  tableName: string,
  resolvedColumns?: readonly string[]
): Promise<unknown[]> {
  // Defense-in-depth: validate table name before SQL interpolation
  assertValidTableName(tableName);

  // Vector tables: explicit column list with the vector cast to text for
  // Prisma deserialization (SELECT * can't express the cast)
  const vectorConfig = VECTOR_SYNC_TABLES[tableName];
  if (vectorConfig !== undefined) {
    const columns = resolvedColumns ?? vectorConfig.columns;
    const rows = await client.$queryRawUnsafe(`
      SELECT ${columns.map(c => (c === vectorConfig.vectorColumn ? `${c}::text as ${c}` : c)).join(', ')}
      FROM "${tableName}"
    `);
    return Array.isArray(rows) ? (rows as unknown[]) : [];
  }

  // Non-vector tables under an allowed schema skew: explicit quoted intersection
  if (resolvedColumns !== undefined) {
    if (resolvedColumns.length === 0) {
      throw new Error(`Cannot fetch table "${tableName}" with zero resolved columns`);
    }
    for (const col of resolvedColumns) {
      assertValidColumnName(col);
    }
    const columnList = resolvedColumns.map(c => `"${c}"`).join(', ');
    const rows = await client.$queryRawUnsafe(`SELECT ${columnList} FROM "${tableName}"`);
    return Array.isArray(rows) ? (rows as unknown[]) : [];
  }

  // Default: fetch all columns
  const rows = await client.$queryRawUnsafe(`SELECT * FROM "${tableName}"`);
  return Array.isArray(rows) ? (rows as unknown[]) : [];
}

/**
 * Get primary key value(s) as a string
 */
function getPrimaryKey(row: unknown, pkField: string | readonly string[]): string {
  if (typeof row !== 'object' || row === null) {
    throw new Error('Row is not an object');
  }

  const rowObj = row as Record<string, unknown>;

  if (typeof pkField === 'string') {
    return String(rowObj[pkField]);
  } else {
    return pkField.map(f => String(rowObj[f])).join('|');
  }
}

/**
 * Build a map of rows keyed by primary key(s)
 */
export function buildRowMap(
  rows: unknown[],
  pkField: string | readonly string[]
): Map<string, unknown> {
  const map = new Map<string, unknown>();

  for (const row of rows) {
    const key = getPrimaryKey(row, pkField);
    map.set(key, row);
  }

  return map;
}

/**
 * Compare timestamps to determine which row is newer
 */
export function compareTimestamps(
  devRow: unknown,
  prodRow: unknown,
  config: (typeof SYNC_CONFIG)[keyof typeof SYNC_CONFIG]
): 'dev-newer' | 'prod-newer' | 'same' {
  const devObj = devRow as Record<string, unknown>;
  const prodObj = prodRow as Record<string, unknown>;

  // Use updatedAt if available, otherwise createdAt
  const timestampField = 'updatedAt' in config ? config.updatedAt : config.createdAt;

  if (timestampField === undefined) {
    return 'same';
  }

  const devTime = devObj[timestampField];
  const prodTime = prodObj[timestampField];

  if (!(devTime instanceof Date) || !(prodTime instanceof Date)) {
    logger.warn({ devTime, prodTime }, 'Non-date timestamps detected');
    return 'same';
  }

  const devTimestamp = devTime.getTime();
  const prodTimestamp = prodTime.getTime();

  if (devTimestamp > prodTimestamp) {
    return 'dev-newer';
  } else if (prodTimestamp > devTimestamp) {
    return 'prod-newer';
  } else {
    return 'same';
  }
}

/**
 * Upsert a row into a table using raw SQL
 */
export async function upsertRow(options: UpsertRowOptions): Promise<void> {
  const {
    client,
    tableName,
    row,
    pkField,
    uuidColumns = [],
    timestampColumns = [],
    excludeColumns = [],
    keepNonNullColumns = [],
  } = options;

  // Defense-in-depth: validate table name before SQL interpolation
  assertValidTableName(tableName);

  if (typeof row !== 'object' || row === null) {
    throw new Error('Row is not an object');
  }

  const rowObj = row as Record<string, unknown>;

  // Filter out excluded columns - these are not synced between environments
  const columns = Object.keys(rowObj).filter(col => !excludeColumns.includes(col));

  // Defense-in-depth: validate all column names before SQL interpolation
  for (const col of columns) {
    assertValidColumnName(col);
  }

  // Build values from filtered columns. FK columns (including circular
  // ones previously stripped to NULL in the two-pass pattern) now pass
  // through as-is — the enclosing transaction has SET CONSTRAINTS ALL
  // DEFERRED, so FK checks fire at COMMIT when all circular rows exist.
  const values = columns.map(col => {
    const val = rowObj[col];
    // Convert Date objects to ISO strings for timestamp columns
    if (timestampColumns.includes(col) && val instanceof Date) {
      return val.toISOString();
    }
    return val;
  });

  // Build parameterized query with type casting where needed
  const placeholders = columns
    .map((col, i) => {
      const placeholder = `$${i + 1}`;
      if (VECTOR_SYNC_TABLES[tableName]?.vectorColumn === col) {
        return `${placeholder}::vector`;
      }
      if (uuidColumns.includes(col)) {
        return `${placeholder}::uuid`;
      }
      if (timestampColumns.includes(col)) {
        return `${placeholder}::timestamptz`;
      }
      return placeholder;
    })
    .join(', ');
  const columnList = columns.map(c => `"${c}"`).join(', ');

  // Build UPDATE SET clause for conflict resolution — all columns
  // participate now that deferred-FK NULL-stripping is gone. Columns in
  // keepNonNullColumns preserve their existing value when EXCLUDED is NULL.
  const updateSet = columns
    .map(c =>
      keepNonNullColumns.includes(c)
        ? `"${c}" = COALESCE(EXCLUDED."${c}", "${tableName}"."${c}")`
        : `"${c}" = EXCLUDED."${c}"`
    )
    .join(', ');

  // Determine conflict columns (primary key only)
  const pkColumns = typeof pkField === 'string' ? [pkField] : Array.from(pkField);
  const conflictColumns = pkColumns.map(c => `"${c}"`).join(', ');

  const query = `
    INSERT INTO "${tableName}" (${columnList})
    VALUES (${placeholders})
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET ${updateSet}
  `;

  await client.$executeRawUnsafe(query, ...values);
}
