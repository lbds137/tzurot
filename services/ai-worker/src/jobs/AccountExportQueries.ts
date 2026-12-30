/**
 * Account Export Queries
 *
 * Bounded cursor-sweep helpers and DB query slices for `AccountExportAssembler`.
 * Kept separate from `AccountExportAssembler.ts` with no back-import to stay
 * well below the ESLint `max-lines` limit and avoid circular dependencies.
 */

import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import { type PrismaClient, type Prisma } from '@tzurot/common-types/services/prisma';
import { isEmptyPersonalityConfig } from '@tzurot/common-types/utils/personalityConfigShape';

/** Page size for cursor sweeps over the big tables (bounded-query rule). */
export const EXPORT_PAGE_SIZE = 1000;

/**
 * Internal retry bookkeeping dropped from the pending-memory export —
 * operational state rather than user content.
 */
export const PENDING_MEMORY_EXPORT_OMIT = {
  attempts: true,
  lastAttemptAt: true,
  error: true,
} as const satisfies Prisma.PendingMemoryOmit;

/**
 * Internal owner-channel mirror message ID dropped from the feedback export —
 * private owner-channel operational state rather than user content.
 */
export const FEEDBACK_EXPORT_OMIT = {
  ownerChannelMessageId: true,
} as const satisfies Prisma.UserFeedbackOmit;

/**
 * One recent-days digest exported under its persona. Only `done` rows
 * that actually hold text ship — the export carries what is on file, not
 * what the live render would still show. The live render additionally gates
 * on age and clear-epoch, which this export does not: an account export is a
 * snapshot of stored data, and erasing stale rows is the retention sweep's
 * job, not this one's. `digest_status`, attempt counts, and the failure
 * class are operational state rather than user content, so they are omitted.
 */
export interface ExportPersonaDigest {
  personalityId: string;
  personalitySlug: string;
  personalityName: string;
  digestText: string;
  generatedAt: Date | null;
  windowStart: Date | null;
}

export type ExportCharacter = Omit<
  Prisma.PersonalityGetPayload<object>,
  'avatarData' | 'voiceReferenceData'
>;

export type ExportPendingMemoryRow = Prisma.PendingMemoryGetPayload<{
  omit: typeof PENDING_MEMORY_EXPORT_OMIT;
}>;

export type ExportFeedbackRow = Prisma.UserFeedbackGetPayload<{
  omit: typeof FEEDBACK_EXPORT_OMIT;
}>;

export interface ExportUsageSummaryRow {
  provider: string;
  model: string;
  _count: { _all: number };
  _sum: { tokensIn: number | null; tokensOut: number | null };
}

export type ExportGuildInfoRow = Prisma.UserGuildInfoGetPayload<object>;

export type ExportPersonalAliasRow = Omit<Prisma.PersonalityAliasGetPayload<object>, 'userId'> & {
  userId: string;
};

/**
 * Name/slug lookup for every personality referenced anywhere in the export.
 * Users converse with characters they don't own, so this is a superset of
 * the owned+co-owned `characters` section — it's what lets the file builder
 * folder conversations/memories/facts by character slug.
 */
export interface PersonalityDirectoryEntry {
  id: string;
  name: string;
  slug: string;
}

/**
 * Cursor-sweep a table without clipping: bounded pages, unbounded total —
 * an export must cover the whole account (same idiom as the broadcast
 * recipient resolver).
 */
export async function sweep<T extends { id: string }>(
  fetchPage: (cursor: string | undefined) => Promise<T[]>
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage(cursor);
    rows.push(...page);
    if (page.length < EXPORT_PAGE_SIZE) {
      return rows;
    }
    cursor = page[page.length - 1].id;
  }
}

export function pageArgs(cursor: string | undefined): {
  take: number;
  orderBy: { id: 'asc' };
  cursor?: { id: string };
  skip?: number;
} {
  return {
    take: EXPORT_PAGE_SIZE,
    orderBy: { id: 'asc' },
    ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
  };
}

/**
 * Every co-ownership junction row for the user. The junction has a composite
 * PK (personalityId, userId); with userId fixed, personalityId is a valid
 * cursor on its own.
 */
export async function sweepOwnerships(prisma: PrismaClient, userId: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.personalityOwner.findMany({
      where: { userId, ...(cursor !== undefined ? { personalityId: { gt: cursor } } : {}) },
      select: { personalityId: true },
      orderBy: { personalityId: 'asc' },
      take: EXPORT_PAGE_SIZE,
    });
    ids.push(...page.map(row => row.personalityId));
    if (page.length < EXPORT_PAGE_SIZE) {
      return ids;
    }
    cursor = page[page.length - 1].personalityId;
  }
}

/**
 * Every guild-membership detail row for the user. `user_guild_infos` has a
 * composite PK (userId, guildId) with no `id` column; with userId fixed,
 * guildId is a valid cursor on its own.
 */
export async function sweepGuildInfos(
  prisma: PrismaClient,
  userId: string
): Promise<ExportGuildInfoRow[]> {
  const rows: ExportGuildInfoRow[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.userGuildInfo.findMany({
      where: { userId, ...(cursor !== undefined ? { guildId: { gt: cursor } } : {}) },
      orderBy: { guildId: 'asc' },
      take: EXPORT_PAGE_SIZE,
    });
    rows.push(...page);
    if (page.length < EXPORT_PAGE_SIZE) {
      return rows;
    }
    cursor = page[page.length - 1].guildId;
  }
}

/**
 * Every recent-days digest that actually holds text, for the exported
 * personas, grouped by persona. A persona with no digest gets no entry.
 */
export async function fetchPersonaDigests(
  prisma: PrismaClient,
  personaIds: string[]
): Promise<Map<string, ExportPersonaDigest[]>> {
  const rows = await sweep(cursor =>
    prisma.personaPersonalityDigest.findMany({
      where: {
        personaId: { in: personaIds },
        digestText: { not: null },
        digestStatus: RECENT_DAYS_DIGEST_STATUS.DONE,
      },
      include: { personality: { select: { slug: true, name: true } } },
      ...pageArgs(cursor),
    })
  );

  const grouped = new Map<string, ExportPersonaDigest[]>();
  for (const row of rows) {
    if (row.digestText === null || row.digestText.length === 0) {
      continue;
    }
    const entry: ExportPersonaDigest = {
      personalityId: row.personalityId,
      personalitySlug: row.personality.slug,
      personalityName: row.personality.name,
      digestText: row.digestText,
      generatedAt: row.generatedAt,
      windowStart: row.windowStart,
    };
    const existing = grouped.get(row.personaId);
    if (existing === undefined) {
      grouped.set(row.personaId, [entry]);
    } else {
      existing.push(entry);
    }
  }
  return grouped;
}

/** Owned + co-owned character definitions, via the ownership junction. */
export async function fetchCharacters(
  prisma: PrismaClient,
  userId: string
): Promise<ExportCharacter[]> {
  const coOwned = await sweepOwnerships(prisma, userId);
  const directlyOwned = await sweep(c =>
    prisma.personality.findMany({
      where: { ownerId: userId },
      select: { id: true },
      ...pageArgs(c),
    })
  );
  const personalityIds = [...new Set([...coOwned, ...directlyOwned.map(row => row.id)])];
  return sweep(c =>
    prisma.personality.findMany({
      where: { id: { in: personalityIds } },
      ...pageArgs(c),
      // Everything except binary blobs — the definition is the user's content.
      omit: { avatarData: true, voiceReferenceData: true },
    })
  );
}

/**
 * {id, name, slug} for every personality the export references — owned
 * characters plus any the user merely conversed with or aliased. FK cascades
 * mean referenced ids ordinarily resolve; the unknown-<id8> fallback keeps
 * the export self-consistent if an id is absent.
 */
export async function buildPersonalityDirectory(
  prisma: PrismaClient,
  characters: ExportCharacter[],
  referencedIds: Iterable<string>
): Promise<PersonalityDirectoryEntry[]> {
  const directory = new Map<string, PersonalityDirectoryEntry>();
  for (const character of characters) {
    directory.set(character.id, {
      id: character.id,
      name: character.name,
      slug: character.slug,
    });
  }

  const missing = [...new Set(referencedIds)].filter(id => !directory.has(id));
  if (missing.length > 0) {
    const rows = await sweep(c =>
      prisma.personality.findMany({
        where: { id: { in: missing } },
        select: { id: true, name: true, slug: true },
        ...pageArgs(c),
      })
    );
    for (const row of rows) {
      directory.set(row.id, row);
    }
    for (const id of missing) {
      if (!directory.has(id)) {
        directory.set(id, {
          id,
          name: 'Unknown character',
          slug: `unknown-${id.slice(0, 8)}`,
        });
      }
    }
  }

  return [...directory.values()];
}

/**
 * The small per-user sections: configs, personal aliases, key/credential
 * metadata, usage aggregate, feedback, job metadata, delivery log, and
 * guild membership details. Fetched in parallel.
 */
export async function fetchAncillarySections(
  prisma: PrismaClient,
  userId: string
): Promise<{
  personalityConfigs: unknown[];
  personaHistoryConfigs: unknown[];
  llmConfigs: unknown[];
  ttsConfigs: unknown[];
  personalAliases: ExportPersonalAliasRow[];
  apiKeyMetadata: unknown[];
  credentialMetadata: unknown[];
  usageSummary: ExportUsageSummaryRow[];
  feedback: ExportFeedbackRow[];
  importJobs: unknown[];
  exportJobs: unknown[];
  releaseDeliveries: unknown[];
  guildInfos: ExportGuildInfoRow[];
}> {
  const [
    personalityConfigs,
    personaHistoryConfigs,
    llmConfigs,
    ttsConfigs,
    personalAliases,
    apiKeyMetadata,
    credentialMetadata,
    usageSummary,
    feedback,
    importJobs,
    exportJobs,
    releaseDeliveries,
    guildInfos,
  ] = await Promise.all([
    sweep(c => prisma.userPersonalityConfig.findMany({ where: { userId }, ...pageArgs(c) })).then(
      // Drop dead anchor rows (every override slice null) — belt-and-suspenders
      // vs. the write-path prune and the one-off cleanup.
      rows => rows.filter(row => !isEmptyPersonalityConfig(row))
    ),
    sweep(c => prisma.userPersonaHistoryConfig.findMany({ where: { userId }, ...pageArgs(c) })),
    sweep(c => prisma.llmConfig.findMany({ where: { ownerId: userId }, ...pageArgs(c) })),
    sweep(c => prisma.ttsConfig.findMany({ where: { ownerId: userId }, ...pageArgs(c) })),
    sweep(c => prisma.personalityAlias.findMany({ where: { userId }, ...pageArgs(c) })).then(rows =>
      rows.filter((row): row is ExportPersonalAliasRow => row.userId !== null)
    ),
    sweep(c =>
      prisma.userApiKey.findMany({
        where: { userId },
        select: { id: true, provider: true, createdAt: true, updatedAt: true },
        ...pageArgs(c),
      })
    ),
    sweep(c =>
      prisma.userCredential.findMany({
        where: { userId },
        select: { id: true, service: true, credentialType: true, createdAt: true, expiresAt: true },
        ...pageArgs(c),
      })
    ),
    prisma.usageLog.groupBy({
      by: ['provider', 'model'],
      where: { userId },
      _count: { _all: true },
      _sum: { tokensIn: true, tokensOut: true },
    }),
    sweep(c =>
      prisma.userFeedback.findMany({
        where: { userId },
        omit: FEEDBACK_EXPORT_OMIT,
        ...pageArgs(c),
      })
    ),
    sweep(c => prisma.importJob.findMany({ where: { userId }, ...pageArgs(c) })),
    sweep(c =>
      prisma.exportJob.findMany({
        where: { userId },
        omit: { fileContent: true, fileData: true },
        ...pageArgs(c),
      })
    ),
    sweep(c => prisma.releaseDeliveryLog.findMany({ where: { userId }, ...pageArgs(c) })),
    sweepGuildInfos(prisma, userId),
  ]);

  return {
    personalityConfigs,
    personaHistoryConfigs,
    llmConfigs,
    ttsConfigs,
    personalAliases,
    apiKeyMetadata,
    credentialMetadata,
    usageSummary,
    feedback,
    importJobs,
    exportJobs,
    releaseDeliveries,
    guildInfos,
  };
}
