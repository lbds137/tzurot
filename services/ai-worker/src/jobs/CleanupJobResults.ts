/**
 * Cleanup Job Results
 *
 * Removes stored job results (`job_results`) past their retention window.
 * Called by the scheduled-jobs worker on an hourly basis.
 *
 * A row goes when either holds:
 * - it is DELIVERED and was delivered more than
 *   JOB_RESULT_DELIVERED_RETENTION_HOURS ago
 * - it was created more than JOB_RESULT_MAX_AGE_HOURS ago, whatever its status
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  JOB_RESULT_DELIVERED_RETENTION_HOURS,
  JOB_RESULT_MAX_AGE_HOURS,
} from '@tzurot/common-types/constants/jobResults';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('cleanup-job-results');

const MS_PER_HOUR = 60 * 60 * 1000;

/** Result of cleanup operation */
interface JobResultCleanupResult {
  /** Number of job results deleted (delivered and undelivered together) */
  deletedCount: number;
  /** Of those, rows that were never confirmed delivered (possibly lost replies) */
  undeliveredCount: number;
  /** Duration of cleanup in milliseconds */
  durationMs: number;
}

/**
 * Delete job results past their retention window.
 *
 * @param prisma - Prisma client for database operations
 * @returns Cleanup result with count of deleted records
 */
export async function cleanupJobResults(prisma: PrismaClient): Promise<JobResultCleanupResult> {
  const startTime = Date.now();
  const deliveredCutoff = new Date(startTime - JOB_RESULT_DELIVERED_RETENTION_HOURS * MS_PER_HOUR);
  const maxAgeCutoff = new Date(startTime - JOB_RESULT_MAX_AGE_HOURS * MS_PER_HOUR);

  try {
    // Delete the never-confirmed rows first: each one is a reply that may have
    // been lost, which the delivered-only count would hide.
    const undelivered = await prisma.jobResult.deleteMany({
      where: { status: 'PENDING_DELIVERY', createdAt: { lt: maxAgeCutoff } },
    });
    const result = await prisma.jobResult.deleteMany({
      where: {
        OR: [
          { status: 'DELIVERED', deliveredAt: { lt: deliveredCutoff } },
          { createdAt: { lt: maxAgeCutoff } },
        ],
      },
    });

    const deletedCount = undelivered.count + result.count;
    const undeliveredCount = undelivered.count;
    const durationMs = Date.now() - startTime;

    if (undeliveredCount > 0) {
      logger.warn(
        { undeliveredCount, durationMs },
        'Removed job results that were never confirmed delivered'
      );
    }

    if (deletedCount > 0) {
      logger.info({ deletedCount, durationMs }, 'Cleanup completed');
    } else {
      logger.debug({ durationMs }, 'No job results to clean up');
    }

    return { deletedCount, undeliveredCount, durationMs };
  } catch (error) {
    logger.error({ err: error }, 'Error during cleanup');
    throw error;
  }
}
