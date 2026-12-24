/**
 * Reads a user's privacy mode from the memory-mode session store, so that one
 * value read on arrival can travel with the turn.
 */

import type { Redis } from 'ioredis';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { effectiveSwitches, readSwitches } from './sessionModeStore.js';

const logger = createLogger('turnModeResolver');

/** The session store could not be read, so the turn's mode is unknown. */
export class TurnModeUnavailableError extends Error {
  constructor(cause: unknown) {
    super('Turn mode store unavailable', { cause });
    this.name = 'TurnModeUnavailableError';
  }
}

/**
 * Resolve the privacy mode for a user (Discord id, the id sessions are keyed
 * on) talking to a personality. A failed read is retried once; a second failure
 * throws, so a caller never proceeds on a guessed mode.
 *
 * @throws TurnModeUnavailableError when both reads fail
 */
export async function resolveTurnMode(
  redis: Redis,
  discordUserId: string,
  personalityId: string
): Promise<TurnMode> {
  const read = async (): Promise<TurnMode> => {
    // One MGET for both switches, so a read cannot straddle a mode change
    const switches = effectiveSwitches(await readSwitches(redis, discordUserId, personalityId));
    return { usesPast: !switches.fresh, leavesTrace: !switches.incognito, knowsYou: true };
  };

  try {
    return await read();
  } catch (error) {
    logger.warn({ err: error, discordUserId, personalityId }, 'Turn mode read failed, retrying');
  }

  try {
    return await read();
  } catch (error) {
    logger.error({ err: error, discordUserId, personalityId }, 'Turn mode read failed twice');
    throw new TurnModeUnavailableError(error);
  }
}
