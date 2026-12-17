/**
 * One-way owner diagnostic-log copy (prod → dev)
 *
 * After every successful non-dry `DatabaseSyncService.sync()`, the owner's
 * recent `llm_diagnostic_logs` rows are copied from prod to dev: upsert by
 * id, bounded to the diagnostic retention window, read and written in small
 * batches (rows carry full conversations — ~260 KB each).
 *
 * One-way by contract: the prod client only ever reads; nothing is written
 * to prod and nothing is deleted in either database. The caller (sync) wraps
 * the copy in its own fail-soft try/catch — a copy failure warns and never
 * fails or rolls back the sync that triggered it.
 *
 * An id-first read (ids + response_message_ids first, full data only for rows
 * dev lacks) was declined at the shipped volume — ~132 owner rows per 7-day
 * window, measured; revisit past ~1000 rows in-window.
 *
 * `llm_diagnostic_logs` is excluded from the bidirectional sync tables
 * (EXCLUDED_TABLES in syncTables.ts) because these rows are ephemeral,
 * environment-scoped debug data; this module is the only sanctioned path for
 * them to cross. The retention window is the same constant ai-worker's
 * cleanup job prunes with, so the copy covers everything prod still holds
 * and dev's own hourly cleanup expires the copies on the same clock.
 *
 * Data scope: the copied rows embed the full assembled prompt, which includes
 * other participants' messages; an erasure for a different user does not
 * reach these dev-side copies — they expire only on dev's own cleanup clock,
 * the same retention window prod's rows expire on. Accepted when the copy
 * shipped; the rationale lives on the tracker task.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { getConfig } from '@tzurot/common-types/config/config';
import { DIAGNOSTIC_LOG_RETENTION_HOURS } from '@tzurot/common-types/constants/diagnostics';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('owner-diagnostic-log-copy');

/** Module-local literal — the table name is never caller-supplied. */
const TABLE = 'llm_diagnostic_logs';

/** Every llm_diagnostic_logs column, in INSERT order (snake_case DB names). */
const COLUMNS = [
  'id',
  'created_at',
  'request_id',
  'trigger_message_id',
  'response_message_ids',
  'personality_id',
  'user_id',
  'guild_id',
  'channel_id',
  'model',
  'provider',
  'duration_ms',
  'data',
] as const;

type DiagnosticLogColumn = (typeof COLUMNS)[number];

/** Per-column SQL cast for the INSERT parameter list (varchar/int columns pass plain). */
const COLUMN_CASTS: Record<DiagnosticLogColumn, string> = {
  id: '::uuid',
  created_at: '::timestamptz',
  request_id: '',
  trigger_message_id: '',
  response_message_ids: '::text[]',
  personality_id: '::uuid',
  user_id: '',
  guild_id: '',
  channel_id: '',
  model: '',
  provider: '',
  duration_ms: '',
  data: '::jsonb',
};

/** Columns the conflict update never touches: the id is the arbiter and
 * created_at stays verbatim from the prod row. */
const NON_UPDATED_COLUMNS: readonly DiagnosticLogColumn[] = ['id', 'created_at'];

/** Rows are ~260 KB; 50 per batch bounds a read at ~13 MB. */
const BATCH_SIZE = 50;

/** The dev-side unique index a colliding request_id violates (schema-pinned). */
const REQUEST_ID_UNIQUE_CONSTRAINT = 'llm_diagnostic_logs_request_id_key';

/**
 * One per-row failure: a request_id collision gets a dedicated warn naming
 * the constraint (the row recurs every sync until the conflicting dev row is
 * removed); every other error keeps the generic warn. Never logs row content.
 */
function logUpsertFailure(rowId: string, error: unknown): void {
  const collisionConstraint = requestIdCollisionConstraint(error);
  if (collisionConstraint !== undefined) {
    logger.warn(
      { rowId, constraint: collisionConstraint },
      'Owner diagnostic-log row request_id collision on dev — row skipped every sync until the conflicting dev row is removed'
    );
  } else {
    logger.warn({ err: error, rowId }, 'Owner diagnostic-log row upsert failed');
  }
}

/**
 * The name of the constraint a request_id collision violated, or undefined
 * when the error is anything else. A bare PG error carries the code and the
 * constraint name at the top level; through a Prisma driver adapter the same
 * violation surfaces as `meta.driverAdapterError.cause` — `originalCode` plus
 * a constraint named by index (pg adapter) or by fields (pglite adapter, where
 * the name is then inferred: this table's only unique index on request_id is
 * the request_id key).
 */
function requestIdCollisionConstraint(error: unknown): string | undefined {
  const direct = error as { code?: unknown; constraint?: unknown } | null;
  if (direct?.code === '23505' && direct.constraint === REQUEST_ID_UNIQUE_CONSTRAINT) {
    return REQUEST_ID_UNIQUE_CONSTRAINT;
  }
  const cause = (
    error as {
      meta?: {
        driverAdapterError?: {
          cause?: { originalCode?: unknown; constraint?: { index?: unknown; fields?: unknown } };
        };
      };
    } | null
  )?.meta?.driverAdapterError?.cause;
  if (cause?.originalCode !== '23505') {
    return undefined;
  }
  if (cause.constraint?.index === REQUEST_ID_UNIQUE_CONSTRAINT) {
    return REQUEST_ID_UNIQUE_CONSTRAINT;
  }
  if (Array.isArray(cause.constraint?.fields) && cause.constraint.fields.includes('request_id')) {
    return REQUEST_ID_UNIQUE_CONSTRAINT;
  }
  return undefined;
}

/** One prod `llm_diagnostic_logs` row, as the raw read returns it. */
interface DiagnosticLogRow {
  id: string;
  created_at: Date;
  request_id: string;
  trigger_message_id: string | null;
  response_message_ids: string[];
  personality_id: string | null;
  user_id: string;
  guild_id: string | null;
  channel_id: string | null;
  model: string;
  provider: string;
  duration_ms: number;
  data: unknown;
}

/** The copy's result. `failed` counts per-row upsert failures only;
 * `updated` counts rows whose DO UPDATE wrote (a patched re-copy) — a
 * guard-skipped no-op re-copy counts as neither copied nor updated. */
export interface OwnerLogCopyOutcome {
  copied: number;
  updated: number;
  failed: number;
  /** INFO lines for the sync response — counts only, never row content. */
  infoLines: string[];
}

/** The sync-response info line for one copy run, or undefined when nothing
 * happened (a nightly sync over rows dev already holds stays silent). No
 * zero segment renders: each count appears only when > 0.
 *
 * Twin rendering of the same counts lives in the bot-client summary
 * (services/bot-client/src/utils/dbSyncSummary.ts, the "Owner prompt logs"
 * line): the wording ("row(s) copied to dev" vs "copied to dev") and the
 * separator (", " vs " · ") diverge on purpose — presentation intent — so
 * the copies stay separate; each is pinned by its own tests. */
function buildCopyInfoLine(copied: number, updated: number, failed: number): string | undefined {
  if (copied + updated + failed === 0) {
    return undefined;
  }
  const parts: string[] = [];
  if (copied > 0) {
    parts.push(`${copied} row(s) copied to dev`);
  }
  if (updated > 0) {
    parts.push(`${updated} updated`);
  }
  if (failed > 0) {
    parts.push(`${failed} failed`);
  }
  return `owner prompt-log copy: ${parts.join(', ')}`;
}

/** Upsert one batch's rows on dev, tallying copied / updated / failed. A
 * row the IS DISTINCT FROM guard skipped (affected 0) counts as neither
 * copied nor updated; a per-row failure is counted and logged, never
 * propagated to the caller. */
async function upsertBatch(
  devClient: PrismaClient,
  batch: DiagnosticLogRow[],
  existingIds: Set<string>
): Promise<{ copied: number; updated: number; failed: number }> {
  let copied = 0;
  let updated = 0;
  let failed = 0;
  for (const row of batch) {
    try {
      const affected = await upsertOwnerLogRow(devClient, row);
      // affected === 0: the IS DISTINCT FROM guard skipped a byte-identical
      // re-copy — counts as neither copied nor updated.
      if (affected === 0) {
        continue;
      }
      if (existingIds.has(row.id)) {
        updated += 1;
      } else {
        copied += 1;
      }
    } catch (error) {
      failed += 1;
      logUpsertFailure(row.id, error);
    }
  }
  return { copied, updated, failed };
}

/**
 * Copy the owner's recent prod diagnostic-log rows to dev. Keyset-paginated
 * read on prod (no writes there), per-row upsert-by-id on dev. Row-level
 * failures are counted and skipped; a read or pre-check failure propagates
 * to the caller's fail-soft handler.
 */
export async function copyOwnerDiagnosticLogs(
  prodClient: PrismaClient,
  devClient: PrismaClient
): Promise<OwnerLogCopyOutcome> {
  const infoLines: string[] = [];
  const ownerId = getConfig().BOT_OWNER_ID;
  if (ownerId === undefined || ownerId.length === 0) {
    infoLines.push('owner prompt-log copy skipped: BOT_OWNER_ID not configured');
    return { copied: 0, updated: 0, failed: 0, infoLines };
  }

  const windowStart = new Date(Date.now() - DIAGNOSTIC_LOG_RETENTION_HOURS * 60 * 60 * 1000);
  let copied = 0;
  let updated = 0;
  let failed = 0;
  let cursor: { createdAt: Date; id: string } | undefined;

  logger.info(
    { ownerId, windowStart: windowStart.toISOString(), batchSize: BATCH_SIZE },
    'Owner prompt-log copy starting'
  );

  for (;;) {
    const batch = await readBatch(prodClient, ownerId, windowStart, cursor);
    if (batch.length === 0) {
      break;
    }
    const existingIds = await fetchExistingDevIds(
      devClient,
      batch.map(row => row.id)
    );
    const batchTally = await upsertBatch(devClient, batch, existingIds);
    copied += batchTally.copied;
    updated += batchTally.updated;
    failed += batchTally.failed;
    const last = batch[batch.length - 1];
    cursor = { createdAt: last.created_at, id: last.id };
    if (batch.length < BATCH_SIZE) {
      break;
    }
  }

  logger.info({ copied, updated, failed }, 'Owner prompt-log copy finished');
  const infoLine = buildCopyInfoLine(copied, updated, failed);
  if (infoLine !== undefined) {
    infoLines.push(infoLine);
  }
  return { copied, updated, failed, infoLines };
}

/**
 * Read one keyset-paginated batch from prod, ascending by (created_at, id).
 * Both values are parameters; the keyset clause appears only from the second
 * batch on. The user_id filter and the retention-window bound are part of the
 * read itself, so a row outside either never leaves prod.
 */
async function readBatch(
  prodClient: PrismaClient,
  ownerId: string,
  windowStart: Date,
  cursor: { createdAt: Date; id: string } | undefined
): Promise<DiagnosticLogRow[]> {
  const keyset = cursor === undefined ? '' : ' AND (created_at, id) > ($3::timestamptz, $4::uuid)';
  const params =
    cursor === undefined
      ? [ownerId, windowStart]
      : [ownerId, windowStart, cursor.createdAt, cursor.id];
  const rows = await prodClient.$queryRawUnsafe<DiagnosticLogRow[]>(
    `SELECT ${COLUMNS.join(', ')}
     FROM ${TABLE}
     WHERE user_id = $1 AND created_at >= $2::timestamptz${keyset}
     ORDER BY created_at, id
     LIMIT ${BATCH_SIZE}`,
    ...params
  );
  return Array.isArray(rows) ? rows : [];
}

/** Dev-side id pre-check: the ids dev already holds (these report as not-copied). */
async function fetchExistingDevIds(devClient: PrismaClient, ids: string[]): Promise<Set<string>> {
  const rows = await devClient.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM ${TABLE} WHERE id = ANY($1::uuid[])`,
    ids
  );
  return new Set(rows.map(row => row.id));
}

/** Upsert one row by id on dev, returning the affected-row count: 1 when the
 * DO UPDATE wrote, 0 when the IS DISTINCT FROM guard skipped, 1 on a fresh
 * insert. The DO UPDATE carries patched values across on re-copy
 * (response_message_ids is patched on prod after the first copy), guarded by
 * a row-wise IS DISTINCT FROM comparison over every updated column, so a
 * byte-identical re-copy skips the rewrite while NULLs compare correctly and
 * any real change still arrives; id and created_at are never updated. */
async function upsertOwnerLogRow(devClient: PrismaClient, row: DiagnosticLogRow): Promise<number> {
  const values = COLUMNS.map(column => row[column]);
  const placeholders = COLUMNS.map((column, i) => `$${i + 1}${COLUMN_CASTS[column]}`).join(', ');
  const updatedColumns = COLUMNS.filter(column => !NON_UPDATED_COLUMNS.includes(column));
  const updateSet = updatedColumns.map(column => `${column} = EXCLUDED.${column}`).join(', ');
  const rowValues = (qualifier: string): string =>
    updatedColumns.map(column => `${qualifier}.${column}`).join(', ');
  return devClient.$executeRawUnsafe(
    `INSERT INTO ${TABLE} (${COLUMNS.join(', ')})
     VALUES (${placeholders})
     ON CONFLICT (id)
     DO UPDATE SET ${updateSet}
     WHERE (${rowValues(TABLE)}) IS DISTINCT FROM (${rowValues('EXCLUDED')})`,
    ...values
  );
}
