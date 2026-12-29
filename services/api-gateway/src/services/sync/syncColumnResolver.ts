/**
 * Schema-skew column resolution for non-vector synced tables.
 *
 * When `allow-schema-skew` is enabled and dev/prod migration versions differ,
 * this module introspects `information_schema.columns` once per client and
 * resolves each non-vector table's column set:
 * - Identical columns on both sides: keep `SELECT *`.
 * - Differing columns: intersect, warn once with skipped non-excluded columns,
 *   and fail loudly if any primary-key or conflict/tombstone timestamp column
 *   is outside the intersection. Clean inserts into the side with extra columns
 *   require those extra columns to be nullable or have a default (otherwise the
 *   flush transaction fails loudly with 23502 and rolls back).
 * - Table present on exactly one side: skip with zero stats and a warning
 *   (pruning a skipped table's tombstones is safe because the missing side has
 *   no rows to resurrect unless a creation migration backfills historical rows).
 * - Table missing on both sides: treat introspection as suspect and keep `SELECT *`.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { resolveTombstoneTimestampColumn, type TableSyncConfig } from './config/syncTables.js';
import { VECTOR_SYNC_TABLES, resolveVectorSyncColumns } from './SyncUpsertBuilder.js';

const logger = createLogger('db-sync');

export interface SyncSchemaColumns {
  dev: Map<string, Set<string>>;
  prod: Map<string, Set<string>>;
}

export type TableColumnResolution =
  | { kind: 'all'; warning?: string }
  | { kind: 'columns'; columns: readonly string[]; warning?: string }
  | { kind: 'skip'; warning: string };

/**
 * Introspect all public-schema table columns from a single database client.
 */
export async function introspectSchemaColumns(
  client: PrismaClient
): Promise<Map<string, Set<string>>> {
  const rows = await client.$queryRaw<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `;

  const byTable = new Map<string, Set<string>>();
  for (const row of rows) {
    let cols = byTable.get(row.table_name);
    if (cols === undefined) {
      cols = new Set();
      byTable.set(row.table_name, cols);
    }
    cols.add(row.column_name);
  }
  return byTable;
}

/**
 * Introspect both databases once per skewed sync run.
 */
export async function introspectSyncSchemas(
  devClient: PrismaClient,
  prodClient: PrismaClient
): Promise<SyncSchemaColumns> {
  const [dev, prod] = await Promise.all([
    introspectSchemaColumns(devClient),
    introspectSchemaColumns(prodClient),
  ]);
  return { dev, prod };
}

/**
 * Load skew-resolution inputs only when migration versions differ under
 * `allow-schema-skew`; returns `undefined` on unskewed runs so callers skip
 * column introspection and keep `SELECT *`.
 */
export async function loadSkewSchemas(
  devClient: PrismaClient,
  prodClient: PrismaClient,
  skewed: boolean
): Promise<SyncSchemaColumns | undefined> {
  if (!skewed) {
    return undefined;
  }
  return introspectSyncSchemas(devClient, prodClient);
}

function assertRequiredSyncColumns(
  tableName: string,
  config: TableSyncConfig,
  intersectionSet: ReadonlySet<string>
): void {
  const pkCols = typeof config.pk === 'string' ? [config.pk] : config.pk;
  for (const pkCol of pkCols) {
    if (!intersectionSet.has(pkCol)) {
      throw new Error(
        `Cannot sync table "${tableName}" under allow-schema-skew: primary-key column "${pkCol}" is not present on both databases`
      );
    }
  }

  const requiredTimestampCols = new Set<string>(
    [config.updatedAt ?? config.createdAt, resolveTombstoneTimestampColumn(config)].filter(
      (col): col is string => col !== undefined
    )
  );
  for (const timestampCol of requiredTimestampCols) {
    if (!intersectionSet.has(timestampCol)) {
      throw new Error(
        `Cannot sync table "${tableName}" under allow-schema-skew: timestamp column "${timestampCol}" is not present on both databases`
      );
    }
  }
}

/**
 * Resolve a non-vector table's sync columns during an allowed schema skew.
 */
export function resolveTableSyncColumns(
  tableName: string,
  config: TableSyncConfig,
  schemas: SyncSchemaColumns
): TableColumnResolution {
  const devCols = schemas.dev.get(tableName) ?? new Set<string>();
  const prodCols = schemas.prod.get(tableName) ?? new Set<string>();

  if (devCols.size === 0 && prodCols.size === 0) {
    const warning = `${tableName}: schema introspection returned no columns on either side — keeping SELECT *`;
    logger.warn({ tableName }, warning);
    return { kind: 'all', warning };
  }

  if (devCols.size === 0 || prodCols.size === 0) {
    const missingSide = devCols.size === 0 ? 'dev' : 'prod';
    const warning = `${tableName}: skipped — table missing on ${missingSide} during schema skew (rows will not sync until the table exists on both databases)`;
    logger.warn({ tableName, missingSide }, warning);
    return { kind: 'skip', warning };
  }

  const intersection = [...devCols].filter(col => prodCols.has(col));
  assertRequiredSyncColumns(tableName, config, new Set(intersection));

  if (devCols.size === prodCols.size && intersection.length === devCols.size) {
    return { kind: 'all' };
  }

  const excluded = new Set(config.excludeColumns ?? []);
  const skipped = [
    ...[...devCols].filter(col => !prodCols.has(col) && !excluded.has(col)),
    ...[...prodCols].filter(col => !devCols.has(col) && !excluded.has(col)),
  ].sort();

  if (skipped.length > 0) {
    const warning = `${tableName}: skipped column(s) during schema skew (${skipped.join(', ')}) — values on rows synced during skew are not copied later by themselves once schemas match; edit the row again or backfill if needed`;
    logger.warn({ tableName, skipped, usableCount: intersection.length }, warning);
    return { kind: 'columns', columns: intersection, warning };
  }

  return { kind: 'columns', columns: intersection };
}

/**
 * Convenience wrapper that records any resolution warning onto the run's list
 * and returns a scan-friendly skip/columns decision.
 */
export function resolveSkewedTableColumns(
  tableName: string,
  config: TableSyncConfig,
  schemas: SyncSchemaColumns,
  warnings: string[]
): { skip: true } | { skip: false; columns?: readonly string[] } {
  const resolution = resolveTableSyncColumns(tableName, config, schemas);
  if (resolution.kind === 'skip') {
    warnings.push(resolution.warning);
    return { skip: true };
  }
  if (resolution.kind === 'columns') {
    if (resolution.warning !== undefined) {
      warnings.push(resolution.warning);
    }
    return { skip: false, columns: resolution.columns };
  }
  if (resolution.warning !== undefined) {
    warnings.push(resolution.warning);
  }
  return { skip: false };
}

/**
 * Resolve the per-run column plan for any synced table during scan:
 * vector tables always use their explicit intersection; non-vector tables
 * intersect only when `skewSchemas` is populated (allowed skew with differing
 * migration versions).
 */
export async function resolveScanColumns(args: {
  devClient: PrismaClient;
  prodClient: PrismaClient;
  tableName: string;
  config: TableSyncConfig;
  skewSchemas: SyncSchemaColumns | undefined;
  warnings: string[];
}): Promise<{ skip: true } | { skip: false; columns?: readonly string[] }> {
  const { devClient, prodClient, tableName, config, skewSchemas, warnings } = args;
  if (tableName in VECTOR_SYNC_TABLES) {
    return {
      skip: false,
      columns: await resolveVectorSyncColumns(devClient, prodClient, tableName),
    };
  }
  if (skewSchemas !== undefined) {
    return resolveSkewedTableColumns(tableName, config, skewSchemas, warnings);
  }
  return { skip: false };
}
