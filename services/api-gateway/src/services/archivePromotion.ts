/**
 * Memory-archive auto-promotion.
 *
 * Evaluates every personality's archive-summary coverage against the flip
 * gate (`FLIP_GATE_TARGET`, shared with the tooling pre-warm sweep report)
 * and promotes anyone at or above it into the two memory-archive render
 * lists (`archiveSplitRenderPersonalities`, `recentDaysDigestPersonalities`).
 * A promotion writes only the admin settings row. Gated end-to-end by the
 * `archivePromotionEnabled` kill switch, a per-personality opt-out list and an
 * explicit per-character condensed-memories "off",
 * all read from `system_settings`.
 */

import type { Prisma, PrismaClient } from '@tzurot/common-types/services/prisma';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { ARCHIVE_SUMMARY_PROMPT_VERSION } from '@tzurot/common-types/constants/memoryArchive';
import {
  FLIP_GATE_TARGET,
  SUMMARY_COVERAGE_WINDOW_DAYS,
  summarizedShare,
} from '@tzurot/common-types/utils/summaryCoverage';
import type {
  MemoryArchivePromoteResponse,
  MemoryArchivePromotion,
} from '@tzurot/common-types/schemas/api/memoryArchive';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { SystemSettings } from '@tzurot/common-types/schemas/api/systemSettings';
import { resolveCondensedMemories } from '@tzurot/common-types/utils/characterMemorySwitches';
import type { SystemSettingsCacheInvalidationService } from '@tzurot/cache-invalidation';
import { tryInvalidateCache } from '../utils/configOverrideHelpers.js';
import {
  ARCHIVE_COVERAGE_SQL,
  MAX_PERSONALITIES_EVALUATED,
  type ArchiveCoverageRow,
} from './archivePromotionSql.js';
import {
  asBag,
  readBoolSetting,
  readSlugListSettingLenient,
  readSlugListSettingStrict,
  readSwitchesSettingLenient,
  readSwitchesSettingStrict,
  MalformedSettingsValue,
} from './archivePromotionSettings.js';

const logger = createLogger('archivePromotion');

export interface ArchivePromotionDeps {
  prisma: PrismaClient;
  systemSettingsInvalidation?: SystemSettingsCacheInvalidationService;
}

/** Thrown when the singleton settings row moved between read and write; caught per-candidate outside the transaction. */
class ConcurrentSettingsWrite extends Error {}

/** Thrown when the candidate's personality row is gone inside the promotion transaction; caught per-candidate outside it. */
class PersonalityMissing extends Error {}

interface PromotionCandidate {
  personalityId: string;
  slug: string;
  coverage: number;
}

/**
 * Read-only guard inside the promotion transaction: the batch snapshot can
 * name a character that has since been deleted, and its slug must not be
 * appended to either list.
 */
// @spec MEM-ARCH-036
async function assertPersonalityExists(
  tx: Prisma.TransactionClient,
  personalityId: string
): Promise<void> {
  const row = await tx.personality.findUnique({
    where: { id: personalityId },
    select: { id: true },
  });
  if (row === null) {
    throw new PersonalityMissing();
  }
}

/**
 * Promote one candidate: append its slug to both render lists (re-reading
 * the settings row fresh so a batch of promotions accumulates rather than
 * clobbering each other), in one transaction, guarded by that row's
 * `updatedAt`. The personality check runs after the list write, so a missing
 * character rolls the appends back with it. A render list or switch map that is
 * present but malformed throws out of the transaction and is counted
 * `skipped.conflicted`, so nothing reconstructed is ever persisted.
 */
async function promoteOne(
  prisma: PrismaClient,
  candidate: PromotionCandidate
): Promise<MemoryArchivePromotion | null> {
  let digestAlreadyHad = false;
  let splitAlreadyHad = false;

  try {
    await prisma.$transaction(async tx => {
      const current = await tx.adminSettings.findUnique({
        where: { id: ADMIN_SETTINGS_SINGLETON_ID },
        select: { systemSettings: true, updatedAt: true },
      });
      if (current === null) {
        throw new ConcurrentSettingsWrite();
      }

      const bag = asBag(current.systemSettings);
      const splitRenderList = readSlugListSettingStrict(bag, 'archiveSplitRenderPersonalities');
      const digestList = readSlugListSettingStrict(bag, 'recentDaysDigestPersonalities');
      // Read for its refusal only: a malformed map may hold a lost "off".
      readSwitchesSettingStrict(bag);
      splitAlreadyHad = splitRenderList.includes(candidate.slug);
      digestAlreadyHad = digestList.includes(candidate.slug);

      const merged = {
        ...bag,
        archiveSplitRenderPersonalities: splitAlreadyHad
          ? splitRenderList
          : [...splitRenderList, candidate.slug],
        recentDaysDigestPersonalities: digestAlreadyHad
          ? digestList
          : [...digestList, candidate.slug],
      };

      const { count } = await tx.adminSettings.updateMany({
        where: { id: ADMIN_SETTINGS_SINGLETON_ID, updatedAt: current.updatedAt },
        data: { systemSettings: merged },
      });
      if (count === 0) {
        throw new ConcurrentSettingsWrite();
      }

      await assertPersonalityExists(tx, candidate.personalityId);
    });
  } catch (error) {
    if (error instanceof MalformedSettingsValue) {
      logger.warn(
        { personalityId: candidate.personalityId, key: error.key },
        'Archive promotion skipped: settings list is malformed'
      );
      return null;
    }
    if (error instanceof ConcurrentSettingsWrite) {
      logger.warn(
        { personalityId: candidate.personalityId },
        'Archive promotion skipped: settings row changed concurrently'
      );
      return null;
    }
    if (error instanceof PersonalityMissing) {
      logger.warn(
        { personalityId: candidate.personalityId },
        'Archive promotion skipped: personality no longer exists'
      );
      return null;
    }
    throw error;
  }

  const writes = {
    archiveSplitRender: !splitAlreadyHad,
    recentDaysDigest: !digestAlreadyHad,
  };
  logger.info(
    { personalityId: candidate.personalityId, coverage: candidate.coverage, writes },
    'Memory archive promotion'
  );
  return {
    personalityId: candidate.personalityId,
    slug: candidate.slug,
    coverage: candidate.coverage,
    writes,
  };
}

/** After a real (non-dry-run) promotion batch, publish the settings invalidation; a throw here never fails the response. */
async function invalidateAfterPromotion(
  deps: ArchivePromotionDeps,
  promoted: MemoryArchivePromotion[]
): Promise<void> {
  const { systemSettingsInvalidation } = deps;

  await tryInvalidateCache(
    systemSettingsInvalidation === undefined
      ? undefined
      : () =>
          systemSettingsInvalidation.invalidateKeys([
            'archiveSplitRenderPersonalities',
            'recentDaysDigestPersonalities',
          ]),
    {}
  );
  if (systemSettingsInvalidation === undefined) {
    logger.warn(
      { promoted: promoted.length },
      'System-settings invalidation service unavailable after archive promotion'
    );
  }
}

interface ReadyClassification {
  /** Personality ids whose coverage share is at or above `FLIP_GATE_TARGET`. */
  readyIds: string[];
  /** Each ready id's share, carried forward so candidates don't re-derive it. */
  coverageByPersonalityId: Map<string, number>;
  /** Count of rows below the gate (including a null share on a zero denominator). */
  notReady: number;
}

/** Splits the raw coverage rows into ready ids (>= the flip gate) vs. not-ready counts. */
function classifyCoverageRows(coverageRows: ArchiveCoverageRow[]): ReadyClassification {
  const coverageByPersonalityId = new Map<string, number>();
  const readyIds: string[] = [];
  let notReady = 0;
  for (const row of coverageRows) {
    const share = summarizedShare(row);
    if (share !== null && share >= FLIP_GATE_TARGET) {
      readyIds.push(row.personality_id);
      coverageByPersonalityId.set(row.personality_id, share);
    } else {
      notReady += 1;
    }
  }
  return { readyIds, coverageByPersonalityId, notReady };
}

interface LoadedPersonality {
  id: string;
  slug: string;
}

/** The batch-snapshot settings the candidate classification reads. */
interface ClassificationSettings {
  optOutList: string[];
  splitRenderList: string[];
  digestList: string[];
  switches: SystemSettings['characterMemorySwitches'];
}

interface CandidateClassification {
  candidates: PromotionCandidate[];
  optedOut: number;
  alreadyListed: number;
}

/**
 * Turns ready personalities into promotion candidates, first-match-wins:
 * opted out → fully converged → candidate. "Converged" means the slug is on
 * BOTH render lists (`splitRenderList` and `digestList`) — a partial match
 * (split-listed but missing the digest listing, or the reverse) still becomes
 * a candidate so the missing append is performed. Opted out means the slug is
 * on the opt-out list OR condensed memories are explicitly off for the
 * character; an explicit "on" does not stop promotion.
 */
function classifyCandidates(
  personalities: LoadedPersonality[],
  settings: ClassificationSettings,
  coverageByPersonalityId: Map<string, number>
): CandidateClassification {
  const { optOutList, splitRenderList, digestList } = settings;
  const candidates: PromotionCandidate[] = [];
  let optedOut = 0;
  let alreadyListed = 0;
  for (const personality of personalities) {
    const condensed = resolveCondensedMemories(personality, {
      characterMemorySwitches: settings.switches,
      archiveSplitRenderPersonalities: splitRenderList,
    });
    const switchedOff = condensed.source === 'explicit' && !condensed.enabled;
    if (switchedOff || optOutList.includes(personality.slug)) {
      optedOut += 1;
      continue;
    }
    const converged =
      splitRenderList.includes(personality.slug) && digestList.includes(personality.slug);
    if (converged) {
      alreadyListed += 1;
      continue;
    }
    candidates.push({
      personalityId: personality.id,
      slug: personality.slug,
      // Every id here came from readyIds, which is exactly what seeded the
      // map — the fallback is unreachable, not a real degraded path.
      coverage: coverageByPersonalityId.get(personality.id) ?? 0,
    });
  }
  return { candidates, optedOut, alreadyListed };
}

/** Dry-run projection: the writes each candidate WOULD receive, no I/O. */
function buildDryRunPromotions(
  candidates: PromotionCandidate[],
  digestListSnapshot: string[],
  splitRenderListSnapshot: string[]
): MemoryArchivePromotion[] {
  return candidates.map(candidate => ({
    personalityId: candidate.personalityId,
    slug: candidate.slug,
    coverage: candidate.coverage,
    writes: {
      archiveSplitRender: !splitRenderListSnapshot.includes(candidate.slug),
      recentDaysDigest: !digestListSnapshot.includes(candidate.slug),
    },
  }));
}

/** @spec MEM-ARCH-033 */
export async function runArchivePromotion(
  deps: ArchivePromotionDeps,
  options: { dryRun?: boolean } = {}
): Promise<MemoryArchivePromoteResponse> {
  const { prisma } = deps;
  const dryRun = options.dryRun === true;

  const settingsRow = await prisma.adminSettings.findUnique({
    where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    select: { systemSettings: true },
  });
  const bag = asBag(settingsRow?.systemSettings);

  if (!readBoolSetting(bag)) {
    return {
      enabled: false,
      evaluated: 0,
      promoted: [],
      skipped: { notReady: 0, optedOut: 0, alreadyListed: 0, conflicted: 0 },
    };
  }

  const optOutList = readSlugListSettingLenient(bag, 'archivePromotionOptOutPersonalities');
  const splitRenderList = readSlugListSettingLenient(bag, 'archiveSplitRenderPersonalities');
  const digestListSnapshot = readSlugListSettingLenient(bag, 'recentDaysDigestPersonalities');

  const coverageRows = await prisma.$queryRawUnsafe<ArchiveCoverageRow[]>(
    ARCHIVE_COVERAGE_SQL,
    ARCHIVE_SUMMARY_PROMPT_VERSION,
    SUMMARY_COVERAGE_WINDOW_DAYS,
    MAX_PERSONALITIES_EVALUATED
  );

  const {
    readyIds,
    coverageByPersonalityId,
    notReady: coverageNotReady,
  } = classifyCoverageRows(coverageRows);

  const personalities =
    readyIds.length === 0
      ? []
      : await prisma.personality.findMany({
          where: { id: { in: readyIds } },
          select: { id: true, slug: true },
          take: readyIds.length,
        });
  // A ready id with no matching personality row cannot be promoted.
  const missingRowNotReady = readyIds.length - personalities.length;

  const { candidates, optedOut, alreadyListed } = classifyCandidates(
    personalities,
    {
      optOutList,
      splitRenderList,
      digestList: digestListSnapshot,
      switches: readSwitchesSettingLenient(bag),
    },
    coverageByPersonalityId
  );
  // Identity maintained by every branch below: evaluated === promoted.length
  // + notReady + optedOut + alreadyListed + conflicted. Pinned by the
  // concurrent-write case in archivePromotion.test.ts and the convergence
  // case in archivePromotion.component.test.ts.
  const skipped = {
    notReady: coverageNotReady + missingRowNotReady,
    optedOut,
    alreadyListed,
  };

  if (dryRun) {
    const promoted = buildDryRunPromotions(candidates, digestListSnapshot, splitRenderList);
    return {
      enabled: true,
      evaluated: coverageRows.length,
      promoted,
      skipped: { ...skipped, conflicted: 0 },
    };
  }

  // The invalidation must fire for whatever committed even if a LATER
  // candidate's write throws — earlier candidates in this batch already
  // committed their transactions, so skipping invalidation on the way out
  // would leave every reader serving stale caches until TTL. `finally`
  // guarantees this without swallowing the error: the throw still propagates
  // (to the scheduler's failure embed, and to whatever caller awaited this).
  const promoted: MemoryArchivePromotion[] = [];
  let conflicted = 0;
  try {
    for (const candidate of candidates) {
      const promotion = await promoteOne(prisma, candidate);
      if (promotion !== null) {
        promoted.push(promotion);
      } else {
        conflicted += 1;
      }
    }
  } finally {
    if (promoted.length > 0) {
      await invalidateAfterPromotion(deps, promoted);
    }
  }

  return {
    enabled: true,
    evaluated: coverageRows.length,
    promoted,
    skipped: { ...skipped, conflicted },
  };
}
