/**
 * Helpers shared by the memory-mode route handlers: the per-mode family in
 * memoryModeHandlers.ts and the named-mode routes in memoryMode.ts. A leaf
 * module, so neither handler file imports the other.
 */

import type { Response } from 'express';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { sendError } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import type { RouteDeps } from '../routeDeps.js';

/** Memory-mode handlers touch only prisma + redis. */
export type MemoryModeDeps = Pick<RouteDeps, 'prisma' | 'redis'>;

/**
 * Get personality name by ID
 */
export async function getPersonalityName(
  prisma: PrismaClient,
  personalityId: string
): Promise<string | null> {
  if (personalityId === 'all') {
    return 'all personalities';
  }

  const personality = await prisma.personality.findUnique({
    where: { id: personalityId },
    select: { name: true },
  });

  return personality?.name ?? null;
}

/** Sends the 503 and returns null when Redis is not configured. */
export function requireModeRedis(deps: { redis?: Redis }, res: Response): Redis | null {
  if (deps.redis === undefined) {
    sendError(
      res,
      ErrorResponses.serviceUnavailable('Redis required for memory modes is not configured')
    );
    return null;
  }
  return deps.redis;
}
