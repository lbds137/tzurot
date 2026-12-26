/**
 * Gateway call helper for acknowledging delivered one-time preset-change
 * notices. Mirrors `reportNotifyOutcomes` (after-spend contract): retries
 * transient gateway failures, logs any error, and never throws.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import { getServiceClient } from './gatewayClients.js';
import {
  withGatewayRetry,
  REPORT_MAX_ATTEMPTS,
  REPORT_RETRY_BASE_DELAY_MS,
} from './gatewayRetry.js';

const logger = createLogger('presetNoticeGatewayCalls');

/**
 * Acknowledge preset-change notice rows that were rendered on a fully
 * delivered reply. Returns true when nothing needed acking or the gateway
 * accepted the ack; returns false on failure and never throws.
 */
export async function reportPresetNoticesShown(ids: string[]): Promise<boolean> {
  if (ids.length === 0) {
    return true;
  }
  try {
    const { result, attempts } = await withGatewayRetry(
      () => getServiceClient().ackPresetChangeNotices({ ids }),
      {
        maxAttempts: REPORT_MAX_ATTEMPTS,
        baseDelayMs: REPORT_RETRY_BASE_DELAY_MS,
        operation: 'acknowledging preset change notices',
      }
    );
    if (!result.ok) {
      logger.error(
        { status: result.status, attempts, count: ids.length },
        'Failed to acknowledge preset change notices'
      );
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err, count: ids.length }, 'Failed to acknowledge preset change notices');
    return false;
  }
}
