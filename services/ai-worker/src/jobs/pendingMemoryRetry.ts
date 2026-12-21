/**
 * Retry policy and Prisma `where` builders for pending_memories.
 *
 * A row whose store failed is retried for a bounded window; its conversation
 * text is deleted a fixed time after creation. The builders are pure so the
 * exact predicates can be asserted and evaluated in tests.
 */

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

export const PENDING_MEMORY_RETRY = {
  /** Days after creation during which a failed row is still retried */
  RETRY_WINDOW_DAYS: 7,
  /** Attempts retried on every sweep before the slow cadence applies */
  FAST_ATTEMPTS: 3,
  /** Minimum time since the last attempt once a row is on the slow cadence */
  SLOW_RETRY_COOLDOWN_MS: 6 * MS_PER_HOUR,
  /** Days after creation at which the row (and its conversation text) is deleted */
  DELETE_AFTER_DAYS: 30,
  /** Sentinel attempts value marking a row that can never be retried (invalid metadata) */
  INVALID_METADATA_ATTEMPTS: 999,
  /** Maximum rows fetched for retry per sweep */
  FETCH_BATCH: 100,
  /** Maximum rows deleted per expiry pass */
  DELETE_BATCH: 500,
} as const;

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * MS_PER_DAY);
}

/** Rows inside the retry window that are due for another attempt */
export function buildRetryEligibleWhere(now: Date): {
  createdAt: { gte: Date };
  attempts: { lt: number };
  OR: ({ attempts: { lt: number } } | { lastAttemptAt: { lte: Date } })[];
} {
  return {
    createdAt: { gte: daysAgo(now, PENDING_MEMORY_RETRY.RETRY_WINDOW_DAYS) },
    attempts: { lt: PENDING_MEMORY_RETRY.INVALID_METADATA_ATTEMPTS },
    OR: [
      { attempts: { lt: PENDING_MEMORY_RETRY.FAST_ATTEMPTS } },
      {
        lastAttemptAt: {
          lte: new Date(now.getTime() - PENDING_MEMORY_RETRY.SLOW_RETRY_COOLDOWN_MS),
        },
      },
    ],
  };
}

/** Rows that will never be retried again but still hold conversation text */
export function buildStuckWhere(now: Date): {
  OR: ({ attempts: { gte: number } } | { createdAt: { lt: Date } })[];
} {
  return {
    OR: [
      { attempts: { gte: PENDING_MEMORY_RETRY.INVALID_METADATA_ATTEMPTS } },
      { createdAt: { lt: daysAgo(now, PENDING_MEMORY_RETRY.RETRY_WINDOW_DAYS) } },
    ],
  };
}

/** Rows old enough that their conversation text must be deleted */
export function buildExpiredWhere(now: Date): { createdAt: { lt: Date } } {
  return { createdAt: { lt: daysAgo(now, PENDING_MEMORY_RETRY.DELETE_AFTER_DAYS) } };
}
