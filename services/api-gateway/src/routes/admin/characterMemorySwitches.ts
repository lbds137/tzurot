/**
 * PATCH /api/admin/settings/character-memory-switches — owner-only write of ONE
 * character's memory switches in the `characterMemorySwitches` map of
 * `admin_settings.system_settings`.
 *
 * The request is a per-character delta with no client concurrency token: the
 * handler reads the row, applies the delta to the stored map and writes
 * conditionally on `updatedAt`. A lost race re-reads and re-applies the delta to
 * the fresh bag, so a concurrent writer's keys survive. A stored map that is
 * present but malformed is refused, never replaced: it may hold a lost "off".
 */

import { type Request, type RequestHandler, type Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import {
  GetSystemSettingsResponseSchema,
  UpdateCharacterMemorySwitchesRequestSchema,
  type SystemSettings,
} from '@tzurot/common-types/schemas/api/systemSettings';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import {
  asBag,
  readSwitchesSettingStrict,
  MalformedSettingsValue,
} from '../../services/archivePromotionSettings.js';
import { toResponseSystemSettings } from '../../services/systemSettingsResponse.js';
import { getOrCreateSettings, resolveUserUuid } from './systemSettings.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('admin-character-memory-switches');

/** Writes attempted before a row that keeps moving is reported as a conflict. */
const MAX_WRITE_ATTEMPTS = 3;

interface AuthenticatedRequest extends Request {
  userId: string;
}

type SwitchMap = SystemSettings['characterMemorySwitches'];
type SwitchChange = z.infer<typeof UpdateCharacterMemorySwitchesRequestSchema>;

/**
 * The map with one character's change applied. Other characters and the switch
 * the request omits carry over; an entry with no explicit choice is dropped.
 */
function applyChange(map: SwitchMap, change: SwitchChange): SwitchMap {
  const { [change.personalityId]: current, ...others } = map;
  const condensed = change.condensed ?? current?.condensed;
  const recap = change.recap ?? current?.recap;
  const entry = {
    ...(condensed !== undefined && condensed !== 'automatic' ? { condensed } : {}),
    ...(recap !== undefined && recap !== 'default' ? { recap } : {}),
  };
  return Object.keys(entry).length === 0 ? others : { ...others, [change.personalityId]: entry };
}

/** The map without the entries of characters that no longer exist. */
async function dropDeadEntries(prisma: PrismaClient, map: SwitchMap): Promise<SwitchMap> {
  const ids = Object.keys(map);
  const rows = await prisma.personality.findMany({
    where: { id: { in: ids } },
    select: { id: true },
    take: ids.length,
  });
  const live = new Set(rows.map(row => row.id));
  return Object.fromEntries(Object.entries(map).filter(([id]) => live.has(id)));
}

/**
 * Apply the change under the `updatedAt` guard. Returns false when every
 * attempt lost the race; throws `MalformedSettingsValue` without writing when
 * the stored map is malformed.
 */
async function writeChange(
  prisma: PrismaClient,
  change: SwitchChange,
  updatedBy: string | null
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const current = await getOrCreateSettings(prisma);
    const bag = asBag(current.systemSettings);
    const stored = await dropDeadEntries(prisma, readSwitchesSettingStrict(bag));
    const characterMemorySwitches = applyChange(stored, change);

    const { count } = await prisma.adminSettings.updateMany({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID, updatedAt: current.updatedAt },
      data: { systemSettings: { ...bag, characterMemorySwitches }, updatedBy },
    });
    if (count > 0) {
      return true;
    }
  }
  return false;
}

/** PATCH /api/admin/settings/character-memory-switches */
// @spec MEM-ARCH-040
export const handleUpdateCharacterMemorySwitches = (deps: RouteDeps): RequestHandler => {
  const { prisma, systemSettingsInvalidation } = deps;

  return asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const parsed = UpdateCharacterMemorySwitchesRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendZodError(res, parsed.error);
    }
    const change = parsed.data;
    const { personalityId, condensed, recap } = change;

    const personality = await prisma.personality.findUnique({
      where: { id: personalityId },
      select: { id: true },
    });
    if (personality === null) {
      sendError(res, ErrorResponses.notFound('Personality'));
      return;
    }

    const userUuid = await resolveUserUuid(prisma, req.userId);
    let written: boolean;
    try {
      written = await writeChange(prisma, change, userUuid);
    } catch (error) {
      if (!(error instanceof MalformedSettingsValue)) {
        throw error;
      }
      logger.warn({ personalityId, key: error.key }, 'Memory switch write refused');
      sendError(
        res,
        ErrorResponses.conflict(`Stored setting ${error.key} is malformed; nothing was written`)
      );
      return;
    }
    if (!written) {
      sendError(res, ErrorResponses.conflict('Settings kept changing underneath you; retry'));
      return;
    }

    logger.info(
      { personalityId, condensed, recap, updatedBy: req.userId },
      'Character memory switches written'
    );

    if (systemSettingsInvalidation !== undefined) {
      try {
        await systemSettingsInvalidation.invalidateKeys(['characterMemorySwitches']);
      } catch (error) {
        logger.warn({ err: error }, 'Failed to publish system-settings invalidation');
      }
    }

    const updated = await getOrCreateSettings(prisma);
    const response = GetSystemSettingsResponseSchema.parse({
      systemSettings: toResponseSystemSettings(updated.systemSettings),
      updatedAt: updated.updatedAt.toISOString(),
    });
    sendCustomSuccess(res, response, StatusCodes.OK);
  });
};
