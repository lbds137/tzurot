/**
 * Retention windows for stored job results (`job_results`), swept hourly by
 * ai-worker's CLEANUP_JOB_RESULTS repeatable job.
 *
 * Both windows are published commitments: docs/legal/PRIVACY_POLICY.md states
 * them to users, so the two must move together.
 */

/** Hours a delivered result is kept after `deliveredAt`. */
export const JOB_RESULT_DELIVERED_RETENTION_HOURS = 24;

/** Hours after `createdAt` at which a result is deleted, whatever its status. */
export const JOB_RESULT_MAX_AGE_HOURS = 168;
