/**
 * Owner-alert publisher (ai-worker producer side).
 *
 * Enqueues a generic owner-channel alert for bot-client's owner-alert worker,
 * deduplicated by a Redis sentinel so a persistent condition alerts once per
 * window. Dedup fails OPEN (a Redis outage may repeat an alert, never swallow
 * one); enqueue failure resolves false rather than throwing, so an alert can
 * never fail the job that raised it.
 *
 * Logs carry only the alert key and job id — alert content is never logged.
 */

import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { JobType, REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { ownerAlertJobDataSchema } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('OwnerAlertPublisher');

/** Dedup window: one alert per alertKey per this many seconds */
export const OWNER_ALERT_DEDUP_SECONDS = 86400;

export interface OwnerAlertInput {
  alertKey: string;
  title: string;
  description: string;
  fields?: { name: string; value: string }[];
}

export interface OwnerAlertPublisher {
  /** Resolves true when an alert was enqueued, false when deduplicated or failed. */
  publish(alert: OwnerAlertInput): Promise<boolean>;
}

export interface OwnerAlertPublisherDeps {
  redis: Pick<Redis, 'set' | 'del'>;
  queue: Pick<Queue, 'add'>;
  /** Clock for the dedup window and job id; defaults to the wall clock */
  now?: () => Date;
}

export function createOwnerAlertPublisher(deps: OwnerAlertPublisherDeps): OwnerAlertPublisher {
  const now = deps.now ?? (() => new Date());

  const sentinelKey = (alertKey: string): string =>
    `${REDIS_KEY_PREFIXES.OWNER_ALERT_SENTINEL}${alertKey}`;

  async function claimWindow(alertKey: string): Promise<boolean> {
    try {
      const claimed = await deps.redis.set(
        sentinelKey(alertKey),
        '1',
        'EX',
        OWNER_ALERT_DEDUP_SECONDS,
        'NX'
      );
      return claimed !== null;
    } catch {
      logger.warn({ alertKey }, 'Owner alert dedup unavailable, publishing anyway (fail-open)');
      return true;
    }
  }

  /** An alert that never reached the queue must not suppress the next attempt for a whole window. */
  async function releaseWindow(alertKey: string): Promise<void> {
    try {
      await deps.redis.del(sentinelKey(alertKey));
    } catch {
      logger.warn({ alertKey }, 'Owner alert sentinel release failed');
    }
  }

  return {
    async publish(alert: OwnerAlertInput): Promise<boolean> {
      const { alertKey } = alert;
      if (!(await claimWindow(alertKey))) {
        return false;
      }

      // Colon-free: BullMQ rejects most colon-bearing custom job ids.
      const windowStart = Math.floor(now().getTime() / (OWNER_ALERT_DEDUP_SECONDS * 1000));
      const jobId = `owner-alert-${alertKey.replaceAll(':', '-')}-${windowStart}`;
      const parsed = ownerAlertJobDataSchema.safeParse({
        requestId: jobId,
        jobType: JobType.OwnerAlert,
        responseDestination: { type: 'api' },
        alertKey,
        title: alert.title,
        description: alert.description,
        fields: alert.fields ?? [],
      });
      if (!parsed.success) {
        logger.warn({ alertKey, issueCount: parsed.error.issues.length }, 'Owner alert invalid');
        await releaseWindow(alertKey);
        return false;
      }

      try {
        await deps.queue.add(JobType.OwnerAlert, parsed.data, { jobId });
        logger.info({ alertKey, jobId }, 'Owner alert enqueued');
        return true;
      } catch {
        logger.warn({ alertKey, jobId }, 'Owner alert enqueue failed');
        await releaseWindow(alertKey);
        return false;
      }
    },
  };
}
