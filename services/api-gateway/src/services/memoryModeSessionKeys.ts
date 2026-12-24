/**
 * Key building, bounded scanning and value parsing shared by the memory-mode
 * session manager and the mode session store. A leaf module: it imports
 * nothing from either, so both can import it without a cycle.
 */

import type { Redis } from 'ioredis';
import {
  type MemoryModeSession,
  MemoryModeSessionSchema,
} from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('memoryModeSessionKeys');

/** Upper bound on keys read per prefix for one user (bounded query). */
export const MAX_SESSIONS_PER_USER = 100;

/** Build the Redis key for one (user, personality-or-'all') session */
export function buildSessionKey(prefix: string, userId: string, personalityId: string): string {
  return `${prefix}${userId}:${personalityId}`;
}

/**
 * Scan for keys matching a pattern without blocking Redis
 *
 * Unlike KEYS which blocks the server, SCAN uses a cursor to iterate
 * incrementally. Each iteration only blocks for a few milliseconds.
 *
 * @param pattern - Redis key pattern (e.g., "incognito:123:*")
 * @returns Array of matching keys
 */
export async function scanSessionKeys(redis: Redis, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';

  do {
    // SCAN returns [nextCursor, keys[]]
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = nextCursor;
    keys.push(...batch);
  } while (cursor !== '0');

  return keys;
}

/**
 * Parse one stored session value. A present key counts as on, so a value that
 * cannot be read is returned as an open-ended session rather than dropped. It
 * is logged with its key and its parse error, and left in Redis. The values
 * this code writes hold only ids, times and a duration; the parse error can
 * still quote part of a corrupt value.
 */
export function parseSessionValue(
  key: string,
  value: string,
  userId: string,
  personalityId: string
): MemoryModeSession {
  try {
    return MemoryModeSessionSchema.parse(JSON.parse(value) as unknown);
  } catch (error) {
    logger.warn({ err: error, key }, 'Unreadable memory-mode session value; treating as on');
    return {
      userId,
      personalityId,
      enabledAt: new Date().toISOString(),
      expiresAt: null,
      duration: 'forever',
    };
  }
}
