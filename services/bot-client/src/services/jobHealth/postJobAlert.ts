/**
 * Post a scheduled-job alert to the owner channel, at most once per dedup
 * window.
 *
 * The sentinel key is the one ai-worker's owner-alert publisher claims, so a
 * "failing" and an "overdue" alert for one job do not both post. It is set only
 * after a delivered post, so a failed one is tried again (pinned by
 * `postJobAlert.test.ts`). Redis errors propagate to the caller.
 */

import type { Client } from 'discord.js';
import type { Redis } from 'ioredis';
import {
  OWNER_ALERT_DEDUP_SECONDS,
  REDIS_KEY_PREFIXES,
} from '@tzurot/common-types/constants/queue';
import type { ScheduledJobAlert } from '@tzurot/common-types/utils/scheduledJobHealth';
import { postOwnerChannelEmbed } from '../../utils/ownerChannel.js';
import { buildOwnerAlertEmbed } from '../ownerAlert/setupOwnerAlertWorker.js';

/** Resolves true when the alert was delivered. */
export async function postJobAlert(
  client: Client,
  redis: Pick<Redis, 'get' | 'set'>,
  alert: ScheduledJobAlert
): Promise<boolean> {
  const key = `${REDIS_KEY_PREFIXES.OWNER_ALERT_SENTINEL}${alert.alertKey}`;
  if ((await redis.get(key)) !== null) {
    return false;
  }
  const delivered = await postOwnerChannelEmbed(client, buildOwnerAlertEmbed(alert));
  if (delivered) {
    await redis.set(key, '1', 'EX', OWNER_ALERT_DEDUP_SECONDS);
  }
  return delivered;
}
