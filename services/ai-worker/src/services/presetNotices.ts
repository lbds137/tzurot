/**
 * Reply-time lookup for one-time preset-change notices.
 *
 * Reads pending notices for the replying user, drops rows whose preset is no
 * longer picked or whose `unshared` preset has been re-shared, groups the
 * remaining rows by `(llmConfigId, changeKind)`, and returns at most
 * `MAX_PRESET_NOTICES_PER_REPLY` notices alongside the exact row IDs to
 * acknowledge after delivery. Fails open on any error so a notice lookup can
 * never cost a user their reply.
 */

import {
  MAX_PRESET_NOTICES_PER_REPLY,
  PRESET_NOTICE_KINDS,
  type PresetNotice,
  type PresetNoticeKind,
} from '@tzurot/common-types/constants/footerVocabulary';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('presetNotices');

/** Bounded ceiling on pending notice rows read per reply. */
const NOTICE_LOAD_LIMIT = 50;

/** Bounded ceiling per pick-surface check for the replying user. */
const PICK_CHECK_LIMIT = 500;

/** Metadata slice spread into a successful generation result. */
export interface LoadedPresetNotices {
  presetNotices?: PresetNotice[];
  presetNoticeIds?: string[];
}

function isPresetNoticeKind(value: string): value is PresetNoticeKind {
  return PRESET_NOTICE_KINDS.some(kind => kind === value);
}

/** Find which of `configIds` are still picked by `userId` on any of the six pick surfaces. */
async function findUserPickedConfigIds(
  prisma: PrismaClient,
  userId: string,
  configIds: string[]
): Promise<Set<string>> {
  const wanted = new Set(configIds);
  const [userRow, userPersonalityRows, personalityDefaultRows, personalityVisionRows] =
    await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { defaultLlmConfigId: true, defaultVisionConfigId: true },
      }),
      prisma.userPersonalityConfig.findMany({
        where: {
          userId,
          OR: [{ llmConfigId: { in: configIds } }, { visionConfigId: { in: configIds } }],
        },
        select: { llmConfigId: true, visionConfigId: true },
        take: PICK_CHECK_LIMIT,
      }),
      prisma.personalityDefaultConfig.findMany({
        where: {
          llmConfigId: { in: configIds },
          personality: { ownerId: userId },
        },
        select: { llmConfigId: true },
        take: PICK_CHECK_LIMIT,
      }),
      prisma.personalityVisionDefaultConfig.findMany({
        where: {
          llmConfigId: { in: configIds },
          personality: { ownerId: userId },
        },
        select: { llmConfigId: true },
        take: PICK_CHECK_LIMIT,
      }),
    ]);

  const picked = new Set<string>();
  const addIfWanted = (id: string | null | undefined): void => {
    if (id !== null && id !== undefined && wanted.has(id)) {
      picked.add(id);
    }
  };

  addIfWanted(userRow?.defaultLlmConfigId);
  addIfWanted(userRow?.defaultVisionConfigId);
  for (const row of userPersonalityRows) {
    addIfWanted(row.llmConfigId);
    addIfWanted(row.visionConfigId);
  }
  for (const row of personalityDefaultRows) {
    addIfWanted(row.llmConfigId);
  }
  for (const row of personalityVisionRows) {
    addIfWanted(row.llmConfigId);
  }
  return picked;
}

/**
 * Load one-time preset-change notices due for `userInternalId`.
 * Returns `{}` when the id is absent, nothing applies, or an error occurs.
 */
export async function loadPresetNotices(
  prisma: PrismaClient,
  userInternalId: string | undefined
): Promise<LoadedPresetNotices> {
  if (userInternalId === undefined) {
    return {};
  }

  try {
    const rows = await prisma.presetChangeNotice.findMany({
      where: { userId: userInternalId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: NOTICE_LOAD_LIMIT,
      include: { llmConfig: { select: { isGlobal: true } } },
    });
    if (rows.length === 0) {
      return {};
    }

    const configIds = [...new Set(rows.map(row => row.llmConfigId))];
    const pickedIds = await findUserPickedConfigIds(prisma, userInternalId, configIds);

    const staleIds: string[] = [];
    const liveRows: {
      id: string;
      llmConfigId: string;
      presetName: string;
      changeKind: PresetNoticeKind;
    }[] = [];

    for (const row of rows) {
      if (
        !isPresetNoticeKind(row.changeKind) ||
        !pickedIds.has(row.llmConfigId) ||
        (row.changeKind === 'unshared' && row.llmConfig.isGlobal)
      ) {
        staleIds.push(row.id);
        continue;
      }
      liveRows.push({
        id: row.id,
        llmConfigId: row.llmConfigId,
        presetName: row.presetName,
        changeKind: row.changeKind,
      });
    }

    if (staleIds.length > 0) {
      await prisma.presetChangeNotice.deleteMany({
        where: { id: { in: staleIds } },
      });
    }

    if (liveRows.length === 0) {
      return {};
    }

    const groups = new Map<
      string,
      { presetName: string; changeKind: PresetNoticeKind; ids: string[] }
    >();
    for (const row of liveRows) {
      const key = `${row.llmConfigId}:${row.changeKind}`;
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.presetName = row.presetName;
        existing.ids.push(row.id);
      } else {
        groups.set(key, {
          presetName: row.presetName,
          changeKind: row.changeKind,
          ids: [row.id],
        });
      }
    }

    const shown = [...groups.values()].slice(0, MAX_PRESET_NOTICES_PER_REPLY);
    return {
      presetNotices: shown.map(({ presetName, changeKind }) => ({ presetName, changeKind })),
      presetNoticeIds: shown.flatMap(group => group.ids),
    };
  } catch (err) {
    logger.warn({ err, userInternalId }, 'Failed to load preset change notices');
    return {};
  }
}
