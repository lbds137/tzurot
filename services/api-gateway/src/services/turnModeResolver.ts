/**
 * Reads a user's privacy mode from the memory-mode session store, so that one
 * value read on arrival can travel with the turn.
 */

import type { Redis } from 'ioredis';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { MemoryModeSessionManager } from './MemoryModeSessionManager.js';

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
  const freshSessions = new MemoryModeSessionManager(redis, 'fresh');
  const incognitoSessions = new MemoryModeSessionManager(redis, 'incognito');

  const read = async (): Promise<TurnMode> => {
    const [fresh, incognito] = await Promise.all([
      freshSessions.isActive(discordUserId, personalityId),
      incognitoSessions.isActive(discordUserId, personalityId),
    ]);
    return { usesPast: !fresh, leavesTrace: !incognito, knowsYou: true };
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
