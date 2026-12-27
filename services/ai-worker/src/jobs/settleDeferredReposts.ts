/**
 * Hourly deferred-repost settlement trigger.
 *
 * ai-worker owns the repo's only job scheduler, while the settlement sweep
 * runs in api-gateway so it shares `ConversationSyncService`'s PluralKit
 * lookup cache, rate-limit cooldown, and edit hooks with sync and live
 * deletes. This job is a thin authenticated POST to the internal trigger
 * route; the returned summary lands in the scheduled worker's completed log.
 */

import { getConfig } from '@tzurot/common-types/config/config';
import {
  SettleDeferredRepostsResponseSchema,
  type SettleDeferredRepostsResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('SettleDeferredRepostsJob');

/** Internal route timeoutMs (30s) + transport headroom. */
const SETTLE_TIMEOUT_MS = 35_000;

export async function triggerSettleDeferredReposts(): Promise<SettleDeferredRepostsResponse> {
  const config = getConfig();
  const gatewayUrl = config.GATEWAY_URL;
  if (gatewayUrl === undefined) {
    throw new Error('GATEWAY_URL not configured — cannot trigger deferred repost settlement');
  }
  const serviceSecret = config.INTERNAL_SERVICE_SECRET;
  if (serviceSecret === undefined || serviceSecret.length === 0) {
    throw new Error(
      'INTERNAL_SERVICE_SECRET not configured — cannot trigger deferred repost settlement (the internal route requires service auth)'
    );
  }

  const response = await fetch(`${gatewayUrl}/api/internal/conversation/settle-deferred-reposts`, {
    method: 'POST',
    headers: { 'X-Service-Auth': serviceSecret, 'content-type': 'application/json' },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Deferred repost settlement trigger failed: HTTP ${response.status}`);
  }

  const summary = SettleDeferredRepostsResponseSchema.parse(await response.json());
  logger.debug({ summary }, 'Deferred repost settlement summary received');
  return summary;
}
