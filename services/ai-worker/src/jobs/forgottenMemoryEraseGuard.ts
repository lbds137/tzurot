/**
 * Production guard for `FORGOTTEN_MEMORY_ERASE_ENABLED`.
 *
 * `FORGOTTEN_MEMORY_ERASE_ENABLED` defaults to `false` so dev/local runs
 * against synced memory data never erase rows. In production, leaving it off
 * suppresses forgotten-memory erasure; this guard warns and publishes a
 * deduplicated owner-channel alert instead of blocking ai-worker startup.
 */

import type { EnvConfig } from '@tzurot/common-types/config/config';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { OwnerAlertInput, OwnerAlertPublisher } from './ownerAlertPublisher.js';

const logger = createLogger('forgottenMemoryEraseGuard');

/** Dedup/log key for the forgotten-memory-erase-disabled production alert. */
export const FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY = 'forgotten-memory-erase-disabled';

export type ForgottenMemoryEraseGuardConfig = Pick<
  EnvConfig,
  'NODE_ENV' | 'RAILWAY_ENVIRONMENT_NAME' | 'FORGOTTEN_MEMORY_ERASE_ENABLED'
>;

export function isProductionEraseEnvironment(
  config: Pick<EnvConfig, 'NODE_ENV' | 'RAILWAY_ENVIRONMENT_NAME'>
): boolean {
  return config.NODE_ENV === 'production' || config.RAILWAY_ENVIRONMENT_NAME === 'production';
}

export function buildForgottenMemoryEraseDisabledAlert(
  config: Pick<EnvConfig, 'NODE_ENV' | 'RAILWAY_ENVIRONMENT_NAME'>
): OwnerAlertInput {
  return {
    alertKey: FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY,
    title: 'Forgotten-memory erasure is off in production',
    description:
      'FORGOTTEN_MEMORY_ERASE_ENABLED is not set to "true" on ai-worker in production. Forgotten memories will only be counted, not erased after 30 days, contradicting the privacy policy. Set FORGOTTEN_MEMORY_ERASE_ENABLED=true on the production ai-worker Railway service (leave it unset in dev).',
    fields: [
      { name: 'Env var', value: 'FORGOTTEN_MEMORY_ERASE_ENABLED' },
      { name: 'NODE_ENV', value: config.NODE_ENV },
      { name: 'Railway env', value: config.RAILWAY_ENVIRONMENT_NAME ?? 'unset' },
    ],
  };
}

/**
 * Warn and publish an owner alert when `FORGOTTEN_MEMORY_ERASE_ENABLED` is off
 * in production. Stays quiet in dev/local or when the flag is on, and catches
 * publisher rejections so alerting does not block startup or retention runs
 * (pinned by `forgottenMemoryEraseGuard.test.ts`).
 */
export async function alertIfForgottenMemoryEraseDisabledInProd(
  config: ForgottenMemoryEraseGuardConfig,
  ownerAlerts: OwnerAlertPublisher
): Promise<boolean> {
  if (!isProductionEraseEnvironment(config) || config.FORGOTTEN_MEMORY_ERASE_ENABLED) {
    return false;
  }

  logger.warn(
    {
      nodeEnv: config.NODE_ENV,
      railwayEnvironment: config.RAILWAY_ENVIRONMENT_NAME ?? null,
    },
    'FORGOTTEN_MEMORY_ERASE_ENABLED is off in production — forgotten memories will not be erased after 30 days'
  );

  try {
    return await ownerAlerts.publish(buildForgottenMemoryEraseDisabledAlert(config));
  } catch (error) {
    logger.warn({ err: error }, 'Failed to publish forgotten-memory-erase-disabled owner alert');
    return false;
  }
}
