/**
 * Prisma Error Utilities
 *
 * Shared helpers for detecting specific Prisma error codes.
 */

/**
 * Check if an error is a Prisma P2002 unique constraint violation.
 * Used for defense-in-depth handling when concurrent requests race
 * past transaction-level conflict checks.
 */
export function isPrismaUniqueConstraintError(error: unknown): error is { code: 'P2002' } {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'P2002';
}

/**
 * Check if an error is a Prisma P2025 "record not found" (an `update`/`delete`
 * whose target row was removed between lookup and write). Duck-typed on `code`
 * like its siblings, so it holds across module/mock boundaries.
 */
export function isPrismaRecordNotFound(error: unknown): error is { code: 'P2025' } {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'P2025';
}

/**
 * Check if an error is a Prisma P2002 unique constraint violation **and**
 * the violated index targets every column in `columns`.
 *
 * Scoping a P2002 catch to a specific target prevents accidental wrapping of
 * unrelated unique-constraint errors. For example, when auto-suffix logic
 * retries on an `(owner_id, name)` collision, a hypothetical PK collision
 * would otherwise also be caught and mislabelled as a name conflict.
 */
export function isPrismaUniqueConstraintErrorOn(
  error: unknown,
  columns: readonly string[]
): error is { code: 'P2002'; meta: { target: string[] } } {
  if (!isPrismaUniqueConstraintError(error)) {
    return false;
  }
  const meta = (error as { meta?: unknown }).meta;
  if (meta === null || typeof meta !== 'object' || !('target' in meta)) {
    return false;
  }
  const target = meta.target;
  if (!Array.isArray(target)) {
    return false;
  }
  return columns.every(col => target.includes(col));
}

/**
 * Check if an error is a Prisma P2003 foreign key violation (a write that
 * references a row which does not exist). The code does not say WHICH key
 * failed: on a table with more than one foreign key, the caller cannot assume.
 */
export function isPrismaForeignKeyError(error: unknown): error is { code: 'P2003' } {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'P2003';
}

/**
 * Check if an error is a Prisma P2028 interactive/batch transaction that
 * expired **after it started** (its `meta.timeTaken` is set). The commit was
 * refused, so the work inside it is discarded and a retry re-runs it.
 *
 * P2028 also covers a transaction that never started (no connection free
 * within `maxWait`). That shape has no numeric `timeTaken`, so this returns
 * false for it: retrying a pool wait adds load to a starved pool.
 */
export function isPrismaTransactionExpiredError(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) {
    return false;
  }
  if (error.code !== 'P2028') {
    return false;
  }
  const meta = (error as { meta?: unknown }).meta;
  return (
    meta !== null &&
    typeof meta === 'object' &&
    'timeTaken' in meta &&
    typeof meta.timeTaken === 'number'
  );
}
