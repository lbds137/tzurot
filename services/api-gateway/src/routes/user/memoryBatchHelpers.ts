/**
 * Private helpers for memoryBatch.ts handlers.
 *
 * Extracted to a sibling file to keep memoryBatch.ts under the max-lines
 * threshold — these helpers are not part of the public API and have exactly
 * one caller each (the corresponding batch handler).
 */

import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { StatusCodes } from 'http-status-codes';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { propagateDeletionToFacts } from '@tzurot/conversation-history';
import type { RouteDeps } from '../routeDeps.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { getOwnedPersonaIds, parseTimeframeFilter } from './memoryHelpers.js';

const logger = createLogger('memory-batch-helpers');

/**
 * 503-guard for Redis-dependent batch routes. Returns the Redis client if
 * configured, otherwise sends a 503 and returns null. Mirrors the pattern
 * in memoryIncognito.ts's `requireRedis`.
 */
export function requireRedis(deps: RouteDeps, res: Response): Redis | null {
  if (deps.redis === undefined) {
    sendError(
      res,
      ErrorResponses.serviceUnavailable(
        'Batch memory operations require Redis; service unavailable.'
      )
    );
    return null;
  }
  return deps.redis;
}

/**
 * Verify that `personaId` belongs to `userId`. Returns false and sends a 403 on
 * failure.
 */
export async function verifyPersonaOwnership(
  prisma: PrismaClient,
  userId: string,
  personaId: string,
  res: Response
): Promise<boolean> {
  const persona = await prisma.persona.findUnique({
    where: { id: personaId },
    select: { id: true, ownerId: true },
  });

  // Intentional 403/404 conflation: a missing persona (`persona` is null) and a
  // persona owned by someone else both return the same `forbidden` response.
  // Distinguishing them would let a caller probe which persona IDs exist
  // (existence enumeration), so we deliberately collapse both into one 403.
  if (persona?.ownerId !== userId) {
    sendError(res, ErrorResponses.forbidden('Persona not found or does not belong to you'));
    return false;
  }
  return true;
}

/**
 * Resolve and validate the persona scope for a batch delete. An explicit
 * persona is ownership-checked and scopes to just that persona; with none
 * given, the scope is every persona the caller owns.
 * Returns null and sends an error response on failure.
 */
export async function resolvePersonaIdsForBatch(
  prisma: PrismaClient,
  userId: string,
  requestedPersonaId: string | undefined,
  res: Response
): Promise<string[] | null> {
  if (requestedPersonaId !== undefined && requestedPersonaId !== '') {
    return (await verifyPersonaOwnership(prisma, userId, requestedPersonaId, res))
      ? [requestedPersonaId]
      : null;
  }

  const ownedIds = await getOwnedPersonaIds(prisma, userId);
  if (ownedIds.length === 0) {
    sendError(res, ErrorResponses.validationError('No persona found. Create one first.'));
    return null;
  }
  return ownedIds;
}

/**
 * Post-consume execute phase for handleBatchDelete. Pulled into its own
 * function so the outer handler stays under the eslint max-lines-per-function
 * threshold. The split is at the natural seam: peek/validate/consume guards
 * the entry; this helper owns timeframe-parse + count + soft-delete + reply.
 */
export interface ExecuteBatchDeleteParams {
  prisma: PrismaClient;
  res: Response;
  discordUserId: string;
  personalityId: string;
  personalityName: string;
  personaIds: string[];
  timeframe: string | undefined;
}

export async function executeBatchDelete(params: ExecuteBatchDeleteParams): Promise<void> {
  const { prisma, res, discordUserId, personalityId, personalityName, personaIds, timeframe } =
    params;

  const where: Prisma.MemoryWhereInput = {
    personaId: { in: personaIds },
    personalityId,
    visibility: 'normal',
    isLocked: false,
  };

  const timeframeParsed = parseTimeframeFilter(timeframe);
  if (timeframeParsed.error !== undefined) {
    sendError(res, ErrorResponses.validationError(timeframeParsed.error));
    return;
  }
  if (timeframeParsed.filter !== null) {
    where.createdAt = timeframeParsed.filter;
  }

  // Memories still waiting for a storage retry. Ahead of the zero-match return
  // (nothing may be stored yet) and of the memory update (the retry inserts only
  // while its pending row exists).
  // eslint-disable-next-line @tzurot/no-direct-memory-retire -- not moved to retireMemories yet (TASK-1869)
  const pending = await prisma.pendingMemory.deleteMany({
    where: {
      personaId: { in: personaIds },
      personalityId,
      ...(timeframeParsed.filter !== null ? { createdAt: timeframeParsed.filter } : {}),
    },
  });

  const countToDelete = await prisma.memory.count({ where });

  if (countToDelete === 0) {
    if (pending.count > 0) {
      logger.warn(
        {
          discordUserId,
          personalityId,
          personaCount: personaIds.length,
          timeframe: timeframe ?? 'all',
          pendingDeleted: pending.count,
        },
        '[Memory] Batch delete removed pending memories only'
      );
    }
    sendCustomSuccess(
      res,
      {
        deletedCount: 0,
        skippedLocked: 0,
        message: 'No memories found matching the criteria',
      },
      StatusCodes.OK
    );
    return;
  }

  const lockedCount = await prisma.memory.count({
    where: {
      personaId: { in: personaIds },
      personalityId,
      visibility: 'normal',
      isLocked: true,
      ...(timeframeParsed.filter !== null ? { createdAt: timeframeParsed.filter } : {}),
    },
  });

  // eslint-disable-next-line @tzurot/no-direct-memory-retire -- not moved to retireMemories yet (TASK-1869)
  const result = await prisma.memory.updateMany({
    where,
    data: { visibility: 'deleted', updatedAt: new Date() },
  });

  if (result.count > 0) {
    // R8 fact layer: retire facts whose sources just died (fail-soft inside).
    await propagateDeletionToFacts(prisma);
  }

  logger.warn(
    {
      discordUserId,
      personalityId,
      personalityName,
      personaCount: personaIds.length,
      timeframe: timeframe ?? 'all',
      deletedCount: result.count,
      skippedLocked: lockedCount,
      pendingDeleted: pending.count,
    },
    '[Memory] Batch delete completed'
  );

  sendCustomSuccess(
    res,
    {
      deletedCount: result.count,
      skippedLocked: lockedCount,
      personalityId,
      personalityName,
      message:
        lockedCount > 0
          ? `Deleted ${result.count} memories. ${lockedCount} locked memories were skipped.`
          : `Deleted ${result.count} memories.`,
    },
    StatusCodes.OK
  );
}
