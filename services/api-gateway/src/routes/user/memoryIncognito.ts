/**
 * User Memory Incognito Routes
 * Incognito mode management - temporarily disable memory writing
 *
 * GET /api/user/memory/incognito - Get current incognito status (optional
 *   `personalityId` query filters to sessions that apply to that character)
 * POST /api/user/memory/incognito - Enable incognito mode
 * DELETE /api/user/memory/incognito - Disable incognito mode
 * POST /api/user/memory/incognito/forget - Retroactively delete recent memories
 *
 * Status/enable/disable are the shared memory-mode handlers (see
 * memoryModeHandlers.ts — fresh mode uses the same machinery); `forget` is
 * write-side-specific and lives here. The generated mounts.ts registers the
 * handler exports directly — there is no local router factory.
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { IncognitoForgetRequestSchema } from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { userRoutes } from '@tzurot/clients';
import {
  deletePendings,
  keepPinnedGroups,
  markHistoryWindowIncognito,
  pinnedGroupsWithin,
  propagateDeletionToFacts,
  retireMemoriesReturning,
} from '@tzurot/conversation-history';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import type { ProvisionedRequest } from '../../types.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';
import { createMemoryModeHandlers } from './memoryModeHandlers.js';
import type { MemoryModeDeps } from './memoryModeShared.js';

const logger = createLogger('user-memory-incognito');

const AFFECTED_PERSONALITIES_LIMIT = 50;

const TIMEFRAME_MS = {
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
} as const;

const incognitoHandlers = createMemoryModeHandlers(
  'incognito',
  {
    alreadyActive: name =>
      `Incognito mode is already active for ${name}. Disable it first to change duration.`,
    enabled: (name, durationLabel) =>
      `👻 Incognito mode enabled for ${name} (${durationLabel}). New memories will NOT be saved.`,
    notActive: name => `Incognito mode was not active for ${name}.`,
    disabled: name =>
      `👻 Incognito mode disabled for ${name}. Memories will now be saved normally.`,
  },
  userRoutes.getIncognitoStatus
);

interface ForgetWindowResult {
  deletedCount: number;
  memoryPersonalityIds: string[];
  historyMarkedCount: number;
  digestsCleared: number;
  pendingDeleted: number;
}

/**
 * Soft-delete matching memories, mark matching conversation_history turns as
 * session-incognito (the digest and cross-channel input source), and drop
 * affected recent-days digests atomically. Soft-deleting (matching
 * memorySingle/memoryBatch/propagation) leaves rows with visibility='deleted'
 * so propagateDeletionToFacts retires derived facts via its deleted-memories
 * join and prevents backfill-ltm from resurrecting forgotten rows.
 */
async function executeForgetWindow(
  prisma: PrismaClient,
  params: { personaIds: string[]; personalityId: string; cutoff: Date }
): Promise<ForgetWindowResult> {
  const { personaIds, personalityId, cutoff } = params;
  const whereClause: Prisma.MemoryWhereInput = {
    personaId: { in: personaIds },
    createdAt: { gte: cutoff },
    isLocked: false, // Don't delete locked memories
    // Only live memories: without this, already-soft-deleted rows are
    // re-counted and the reported "forgot N memories" total is inflated.
    visibility: 'normal',
    ...(personalityId !== 'all' ? { personalityId } : {}),
  };

  return prisma.$transaction(async tx => {
    // History first: the reroll commit and abort and the forget-deleted-messages
    // path also lock history before memories. The test "locks history, then
    // deletes pending rows, then memories, then digests" pins this order; it
    // does not show what two concurrent sessions do.
    const historyResult = await markHistoryWindowIncognito(tx, {
      personaIds,
      ...(personalityId !== 'all' ? { personalityId } : {}),
      cutoff,
    });

    // Memories still waiting for a storage retry. Must precede the memory update:
    // the retry inserts only while its pending row exists.
    const pending = await deletePendings(tx, {
      personaId: { in: personaIds },
      createdAt: { gte: cutoff },
      ...(personalityId !== 'all' ? { personalityId } : {}),
    });

    // Read right before the write. No window here: a locked chunk outside the
    // cutoff still protects its siblings inside it.
    const pinned = await pinnedGroupsWithin(tx, {
      personaId: { in: personaIds },
      ...(personalityId !== 'all' ? { personalityId } : {}),
    });
    const deletedRows = await retireMemoriesReturning(tx, pending, {
      ...whereClause,
      AND: [keepPinnedGroups(pinned)],
    });

    const memoryPIds = [...new Set(deletedRows.map(row => row.personalityId))];
    const digestPersonalityIds = [
      ...new Set([...memoryPIds, ...historyResult.affectedPersonalityIds]),
    ];

    if (digestPersonalityIds.length === 0) {
      return {
        deletedCount: 0,
        memoryPersonalityIds: [] as string[],
        historyMarkedCount: 0,
        digestsCleared: 0,
        pendingDeleted: pending.count,
      };
    }

    const digestResult = await tx.personaPersonalityDigest.deleteMany({
      where: {
        personaId: { in: personaIds },
        personalityId: { in: digestPersonalityIds },
      },
    });

    return {
      deletedCount: deletedRows.length,
      memoryPersonalityIds: memoryPIds,
      historyMarkedCount: historyResult.markedCount,
      digestsCleared: digestResult.count,
      pendingDeleted: pending.count,
    };
  }, mainPoolTransactionOptions());
}

/**
 * Handler for POST /api/user/memory/incognito/forget
 * Retroactively soft-delete recent unlocked memories, mark the window's
 * conversation_history rows as session-incognito so future digests and
 * cross-channel reads exclude those turns, clear affected recent-days digests,
 * and retire facts sourced from the deleted memories.
 */
async function handleForget(
  prisma: PrismaClient,
  req: ProvisionedRequest,
  res: Response
): Promise<void> {
  const discordUserId = req.userId;
  const parseResult = IncognitoForgetRequestSchema.safeParse(req.body);

  if (!parseResult.success) {
    sendError(res, ErrorResponses.validationError(parseResult.error.message));
    return;
  }

  const { personalityId, timeframe } = parseResult.data;

  const userId = resolveProvisionedUserId(req);

  // Every persona the user owns, not only the default one
  const personaIds = await getOwnedPersonaIds(prisma, userId);
  if (personaIds.length === 0) {
    sendCustomSuccess(
      res,
      {
        deletedCount: 0,
        personalities: [],
        message: 'No persona found - no memories to delete.',
      },
      StatusCodes.OK
    );
    return;
  }

  const now = new Date();
  const cutoff = new Date(now.getTime() - TIMEFRAME_MS[timeframe]);

  const { deletedCount, memoryPersonalityIds, historyMarkedCount, digestsCleared, pendingDeleted } =
    await executeForgetWindow(prisma, { personaIds, personalityId, cutoff });

  if (deletedCount > 0) {
    // R8 fact layer: retire facts sourced from the deleted memories (fail-soft
    // inside, so run after the transaction commits to avoid aborting the tx).
    await propagateDeletionToFacts(prisma);
  }

  // Name lookup is read-only display data — keep it outside the interactive
  // transaction so row locks from the updates above are released first.
  const personalities =
    memoryPersonalityIds.length > 0
      ? await prisma.personality.findMany({
          where: { id: { in: memoryPersonalityIds } },
          select: { name: true },
          take: AFFECTED_PERSONALITIES_LIMIT,
        })
      : [];
  const personalityNames = personalities.map(p => p.name);

  logger.info(
    {
      discordUserId,
      personalityId,
      timeframe,
      deletedCount,
      historyMarkedCount,
      digestsCleared,
      pendingDeleted,
      cutoff: cutoff.toISOString(),
    },
    'Retroactive forget executed'
  );

  sendCustomSuccess(
    res,
    {
      deletedCount,
      personalities: personalityNames,
      message:
        deletedCount > 0
          ? `🗑️ Deleted ${deletedCount} memories from the last ${timeframe}.`
          : `No memories found in the last ${timeframe} to delete.`,
    },
    StatusCodes.OK
  );
}

// ===== Handler factories ===================================================

/** GET /api/user/memory/incognito */
export const handleGetIncognitoStatus = incognitoHandlers.handleStatus;

/** POST /api/user/memory/incognito */
export const handleEnableIncognito = incognitoHandlers.handleEnable;

/** DELETE /api/user/memory/incognito */
export const handleDisableIncognito = incognitoHandlers.handleDisable;

/** POST /api/user/memory/incognito/forget */
export const handleIncognitoForget = (deps: MemoryModeDeps): RequestHandler =>
  asyncHandler((req: ProvisionedRequest, res: Response) => handleForget(deps.prisma, req, res));
