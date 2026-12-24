/**
 * User Memory Routes
 * LTM (Long-Term Memory) management endpoints
 *
 * This module owns only the stats handler; its siblings (memoryList,
 * memorySearch, memorySingle, memoryBatch, memoryIncognito, memoryFresh)
 * own the rest of the /user/memory/* surface. The generated mounts.ts
 * registers every handler export directly — there is no local router
 * factory.
 */

import { type RequestHandler, type Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { idPrefix } from '@tzurot/common-types/utils/logContentPreview';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { userRoutes } from '@tzurot/clients';
import { sessionModeFor } from '@tzurot/common-types/types/memory-modes';
import type { RouteDeps } from '../routeDeps.js';
import { effectiveSwitches, readSwitches } from '../../services/sessionModeStore.js';
import { withManifestInput } from '../../utils/manifestInput.js';
import { sendCustomSuccess } from '../../utils/responseHelpers.js';
import type { ProvisionedRequest } from '../../types.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { getDefaultPersonaId, getOwnedPersonaIds, getPersonalityById } from './memoryHelpers.js';

const logger = createLogger('user-memory');

/** Upper bound on persona rows read for the per-persona breakdown. */
const PERSONA_BREAKDOWN_LIMIT = 100;

interface PersonaBreakdownEntry {
  personaId: string;
  name: string;
  totalCount: number;
  lockedCount: number;
}

/**
 * Per-persona live-memory counts for one personality, limited to personas that
 * hold at least one memory. Sorted by name, then id.
 */
async function buildPersonaBreakdown(
  prisma: RouteDeps['prisma'],
  personaIds: string[],
  personalityId: string
): Promise<PersonaBreakdownEntry[]> {
  const where = { personaId: { in: personaIds }, personalityId, visibility: 'normal' };
  const [totals, locked] = await Promise.all([
    prisma.memory.groupBy({ by: ['personaId'], where, _count: { _all: true } }),
    prisma.memory.groupBy({
      by: ['personaId'],
      where: { ...where, isLocked: true },
      _count: { _all: true },
    }),
  ]);

  const lockedById = new Map(locked.map(row => [row.personaId, row._count._all]));
  const withMemories = totals.flatMap(row =>
    row.personaId === null ? [] : [{ id: row.personaId, total: row._count._all }]
  );
  if (withMemories.length === 0) {
    return [];
  }

  const names = await prisma.persona.findMany({
    where: { id: { in: withMemories.map(p => p.id) } },
    select: { id: true, name: true },
    take: PERSONA_BREAKDOWN_LIMIT,
  });
  const nameById = new Map(names.map(p => [p.id, p.name]));

  return withMemories
    .flatMap(p => {
      const name = nameById.get(p.id);
      return name === undefined
        ? []
        : [
            {
              personaId: p.id,
              name,
              totalCount: p.total,
              lockedCount: lockedById.get(p.id) ?? 0,
            },
          ];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.personaId.localeCompare(b.personaId));
}

/** Handler for GET /user/memory/stats */

export const handleGetStats = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return withManifestInput(
    userRoutes.getStats,
    async (req: ProvisionedRequest, res: Response, { query }) => {
      const discordUserId = req.userId;
      const { personalityId } = query;

      const userId = resolveProvisionedUserId(req);

      const personality = await getPersonalityById(prisma, personalityId, res);
      if (!personality) {
        return;
      }

      const config = await prisma.userPersonalityConfig.findUnique({
        where: { userId_personalityId: { userId, personalityId } },
        select: { personaId: true },
      });

      // The two privacy switches are Redis sessions (specific-or-global); without
      // Redis the honest answer for a stats display is "not active" (normal).
      const switches =
        deps.redis !== undefined
          ? effectiveSwitches(await readSwitches(deps.redis, discordUserId, personalityId))
          : { fresh: false, incognito: false };
      const freshModeEnabled = switches.fresh;
      const effectiveMode = sessionModeFor(switches);

      // Counts span every owned persona; the wire `personaId` field stays the
      // persona the user would be acting as (override, else default, else first owned).
      const [personaIds, defaultPersonaId] = await Promise.all([
        getOwnedPersonaIds(prisma, userId),
        getDefaultPersonaId(prisma, userId),
      ]);
      const personaId = config?.personaId ?? defaultPersonaId ?? personaIds[0];

      if (personaIds.length === 0 || personaId === undefined) {
        sendCustomSuccess(
          res,
          {
            personalityId,
            personalityName: personality.name,
            personaId: null,
            totalCount: 0,
            lockedCount: 0,
            oldestMemory: null,
            newestMemory: null,
            freshModeEnabled,
            effectiveMode,
            personas: [],
          },
          StatusCodes.OK
        );
        return;
      }

      const [totalCount, lockedCount, oldestMemory, newestMemory, personas] = await Promise.all([
        prisma.memory.count({
          where: { personaId: { in: personaIds }, personalityId, visibility: 'normal' },
        }),
        prisma.memory.count({
          where: {
            personaId: { in: personaIds },
            personalityId,
            visibility: 'normal',
            isLocked: true,
          },
        }),
        prisma.memory.findFirst({
          where: { personaId: { in: personaIds }, personalityId, visibility: 'normal' },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
        prisma.memory.findFirst({
          where: { personaId: { in: personaIds }, personalityId, visibility: 'normal' },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        }),
        buildPersonaBreakdown(prisma, personaIds, personalityId),
      ]);

      logger.debug(
        { discordUserId, personalityId, personaId: idPrefix(personaId), totalCount },
        'Stats retrieved'
      );

      sendCustomSuccess(
        res,
        {
          personalityId,
          personalityName: personality.name,
          personaId,
          totalCount,
          lockedCount,
          oldestMemory: oldestMemory?.createdAt?.toISOString() ?? null,
          newestMemory: newestMemory?.createdAt?.toISOString() ?? null,
          freshModeEnabled,
          effectiveMode,
          personas,
        },
        StatusCodes.OK
      );
    }
  );
};
