/**
 * Gateway call helper for acknowledging delivered timed privacy-mode ended
 * notices. Mirrors `reportPresetNoticesShown`: retries transient gateway
 * failures, logs any error, and never throws.
 */

import type { ModeEndedMarkerRef } from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getServiceClient } from './gatewayClients.js';
import {
  withGatewayRetry,
  REPORT_MAX_ATTEMPTS,
  REPORT_RETRY_BASE_DELAY_MS,
} from './gatewayRetry.js';

const logger = createLogger('modeEndedGatewayCalls');

/**
 * Compare-and-delete mode-ended markers that were rendered on a fully
 * delivered reply. Returns true when nothing needed acking or the gateway
 * accepted the ack; returns false on failure and never throws.
 */
export async function reportModeEndedShown(
  discordId: string,
  markers: readonly ModeEndedMarkerRef[]
): Promise<boolean> {
  if (markers.length === 0) {
    return true;
  }
  try {
    const { result, attempts } = await withGatewayRetry(
      () => getServiceClient().ackModeEndedNotices({ discordId, markers: [...markers] }),
      {
        maxAttempts: REPORT_MAX_ATTEMPTS,
        baseDelayMs: REPORT_RETRY_BASE_DELAY_MS,
        operation: 'acknowledging mode-ended notices',
      }
    );
    if (!result.ok) {
      logger.error(
        { status: result.status, attempts, count: markers.length },
        'Failed to acknowledge mode-ended notices'
      );
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err, count: markers.length }, 'Failed to acknowledge mode-ended notices');
    return false;
  }
}
