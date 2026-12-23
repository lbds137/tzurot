/**
 * The `systemSettings` value the admin settings routes answer with, built from
 * the stored bag. Response-only: writes keep storing the raw bag.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import { SystemSettingsSchema } from '@tzurot/common-types/schemas/api/systemSettings';
import { asBag } from './archivePromotionSettings.js';

const logger = createLogger('systemSettingsResponse');

type SettingKey = keyof typeof SystemSettingsSchema.shape;

/**
 * A known key whose stored value fails its own schema is left out, so one bad
 * value cannot fail the response of a write that already committed. Unknown
 * keys pass through untouched.
 */
export function toResponseSystemSettings(column: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(asBag(column)).filter(([key, value]) => {
      if (!Object.hasOwn(SystemSettingsSchema.shape, key)) {
        return true;
      }
      const valid = SystemSettingsSchema.shape[key as SettingKey].safeParse(value).success;
      if (!valid) {
        logger.warn({ key }, 'Stored system setting is malformed; left out of the response');
      }
      return valid;
    })
  );
}
