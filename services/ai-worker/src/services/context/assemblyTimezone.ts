/**
 * The clock an assembled context uses. An anonymous summon reads no one's zone,
 * so it gets the default; every other turn reads the invoking person's zone.
 */

import { DEFAULT_USER_TIMEZONE } from '@tzurot/common-types/constants/timezone';
import { type SummonAnonymity } from '@tzurot/common-types/types/summon-anonymity';
import type { ContextDataSource } from './types.js';

export async function resolveAssemblyTimezone(
  summon: SummonAnonymity,
  userId: string,
  dataSource: Pick<ContextDataSource, 'getUserTimezone'>
): Promise<string> {
  if (summon.kind === 'incognito') {
    return DEFAULT_USER_TIMEZONE;
  }
  return dataSource.getUserTimezone(userId);
}
