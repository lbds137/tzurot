import { PGVECTOR_SEARCH } from '../constants/pgvector.js';
import { createLogger } from '../utils/logger.js';
import { isPrismaTransactionExpiredError } from '../utils/prismaErrors.js';
import type { Prisma, PrismaClient } from './prisma.js';

const logger = createLogger('VectorSearch');

/**
 * One search attempt: the set_config and the query in a single batch, with the
 * search's own timeout. Builds fresh Prisma promises on every call, so a retry
 * never re-awaits a settled promise.
 */
async function runSearchAttempt<T>(prisma: PrismaClient, query: Prisma.Sql): Promise<T> {
  const [, rows] = await prisma.$transaction(
    [
      prisma.$executeRaw`SELECT set_config('ivfflat.probes', ${String(PGVECTOR_SEARCH.IVFFLAT_PROBES)}, true)`,
      prisma.$queryRaw<T>(query),
    ],
    { timeout: PGVECTOR_SEARCH.TRANSACTION_TIMEOUT_MS }
  );
  return rows;
}

/**
 * Run a pgvector similarity query with exact-recall IVFFlat settings.
 *
 * `set_config(..., true)` is transaction-local (SET LOCAL), so it and the query
 * run in ONE `$transaction` batch on the same connection; the setting ends with
 * the transaction and does not leak to other queries on the pooled connection
 * (probed on dev through the driver adapter with a one-connection pool: SHOW
 * inside the batch returned the set value, a later query returned 1). Unit
 * test `vectorSearch.test.ts` pins only the ordering within one `$transaction`.
 * Every `<=>` query site goes through this helper.
 *
 * The batch runs under `PGVECTOR_SEARCH.TRANSACTION_TIMEOUT_MS`, not Prisma's
 * 5 s default: a cold read can take longer, and Prisma refuses the COMMIT once
 * the timeout passes, discarding rows that were already read. When that happens
 * (P2028 with a numeric `timeTaken`) the search is retried up to
 * `PGVECTOR_SEARCH.MAX_ATTEMPTS`. The retry is safe because the batch is
 * read-only (a SELECT plus a transaction-local set_config): running it twice
 * writes nothing. A P2028 without `timeTaken` (the transaction never started)
 * is not retried. Durations are logged; the query, the vector and the rows are not.
 */
export async function queryRawWithExactVectorSearch<T>(
  prisma: PrismaClient,
  query: Prisma.Sql
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    try {
      const rows = await runSearchAttempt<T>(prisma, query);
      const durationMs = Date.now() - startedAt;
      if (durationMs >= PGVECTOR_SEARCH.SLOW_SEARCH_MS) {
        logger.info({ durationMs, attempt }, 'Slow vector search');
      }
      return rows;
    } catch (error) {
      if (!isPrismaTransactionExpiredError(error)) {
        throw error;
      }
      const durationMs = Date.now() - startedAt;
      if (attempt >= PGVECTOR_SEARCH.MAX_ATTEMPTS) {
        logger.error(
          { err: error, durationMs, attempt },
          'Vector search transaction expired on every attempt'
        );
        throw error;
      }
      logger.warn({ durationMs, attempt }, 'Vector search transaction expired, retrying');
    }
  }
}
