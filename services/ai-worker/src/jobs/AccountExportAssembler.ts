/**
 * Account Export Assembler
 *
 * Pure DB-read assembly of a user's full-account export data (data
 * portability). Separated from the job wrapper for testability. AccountExportFiles
 * turns this data into the per-section ZIP file map.
 *
 * Deliberate exclusions, each documented in the export README so the user
 * sees them: secret material (BYOK keys/credentials export metadata only —
 * encrypted blobs are useless and plaintext behind a bearer-URL is a
 * hazard), embedding vectors (model internals, not user content), avatar and
 * voice-reference binaries (avatars are re-downloadable via /avatars; voice
 * references were user-supplied), stored export-file contents, and raw
 * usage logs (an aggregate summary ships instead).
 */

import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { type PrismaClient, type Prisma } from '@tzurot/common-types/services/prisma';
import { exportedRowFilters } from '@tzurot/common-types/utils/exportedRowFilters';
import {
  PENDING_MEMORY_EXPORT_OMIT,
  buildPersonalityDirectory,
  fetchAncillarySections,
  fetchCharacters,
  fetchPersonaDigests,
  pageArgs,
  sweep,
  type ExportCharacter,
  type ExportFeedbackRow,
  type ExportGuildInfoRow,
  type ExportPendingMemoryRow,
  type ExportPersonaDigest,
  type ExportPersonalAliasRow,
  type ExportUsageSummaryRow,
  type PersonalityDirectoryEntry,
} from './AccountExportQueries.js';

export type {
  ExportCharacter,
  ExportFeedbackRow,
  ExportGuildInfoRow,
  ExportPendingMemoryRow,
  ExportPersonaDigest,
  ExportPersonalAliasRow,
  ExportUsageSummaryRow,
  PersonalityDirectoryEntry,
};

const PROFILE_SELECT = {
  discordId: true,
  username: true,
  timezone: true,
  nsfwVerified: true,
  nsfwVerifiedAt: true,
  notifyEnabled: true,
  notifyLevel: true,
  createdAt: true,
  /** Personal config-cascade defaults (the user tier — what /settings
   *  defaults writes). Exported as the user's own data. */
  configDefaults: true,
} as const;

export type ExportProfile = Prisma.UserGetPayload<{ select: typeof PROFILE_SELECT }>;
export type ExportAdminSettings = Prisma.AdminSettingsGetPayload<object>;

export type ExportPersona = Prisma.PersonaGetPayload<object> & {
  /** Recent-days digests for this persona — one per character it has one for. */
  digests: ExportPersonaDigest[];
};
export type ExportConversationRow = Prisma.ConversationHistoryGetPayload<object>;
/**
 * Summarizer/retrieval bookkeeping dropped from the memory export — operational
 * state rather than user content, the same rule the recent-days digest export
 * applies to its own status/attempt columns. `assistantSummary` is kept
 * because it summarizes the user's own conversation.
 */
const MEMORY_EXPORT_OMIT = {
  summaryStatus: true,
  summaryAttempts: true,
  summaryModel: true,
  summaryPromptVersion: true,
  sourceContentHash: true,
  summaryRequestedAt: true,
  summaryCompletedAt: true,
  summaryLastError: true,
  lastRetrievedAt: true,
  retrievalCount: true,
  factsExtractedAt: true,
} as const satisfies Prisma.MemoryOmit;

export type ExportMemoryRow = Prisma.MemoryGetPayload<{ omit: typeof MEMORY_EXPORT_OMIT }>;
export type ExportFactRow = Prisma.MemoryFactGetPayload<object>;

export interface AccountExportData {
  meta: {
    exportedAt: string;
    formatVersion: 3;
    notes: string[];
  };
  profile: ExportProfile;
  personas: ExportPersona[];
  characters: ExportCharacter[];
  personalityDirectory: PersonalityDirectoryEntry[];
  conversationHistory: ExportConversationRow[];
  memories: ExportMemoryRow[];
  facts: ExportFactRow[];
  pendingMemories: ExportPendingMemoryRow[];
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
  shapesMappings: unknown[];
  guildInfos: ExportGuildInfoRow[];
  /** Raw command-telemetry rows (name, outcome, latency, coarse location —
   *  never message content); see the fetch site for why this is the
   *  assembler's first Discord-id-keyed section rather than internal-UUID. */
  commandEvents: unknown[];
  /** The global admin-settings row — populated only when the exporting user
   *  is the superuser (the owner IS the admin); null for everyone else. */
  adminSettings: ExportAdminSettings | null;
}

export const EXPORT_NOTES = [
  'API keys and external credentials are listed as metadata only; secret material is never exported.',
  'Memory embedding vectors are model internals and are not included.',
  'Avatar images and voice-reference audio binaries are not included; avatars remain downloadable from the bot while the character exists.',
  'Stored export/import file contents are not re-embedded; only job metadata is listed.',
  'Usage is an aggregate summary per provider/model; raw per-request logs are not included.',
  'Memory rows omit internal bookkeeping (summarization status, attempt counts, internal error text, summarizer model and prompt-version stamps, request/completion timestamps, content hashes, and retrieval counters with their timestamps); memories you have not forgotten are included, with their content and summary.',
  'Pending memories omit internal retry bookkeeping (attempt counts, last-attempt timestamps, and internal error text).',
  'Forgotten memories and facts, deleted messages and rerolled replies are not included. A deleted message or rerolled reply is erased by a daily cleanup at most about 30 days after it was deleted. A forgotten memory is erased by a daily cleanup about 30 days after it was forgotten. A forgotten fact stays stored, hidden, until its persona or character is deleted, or the account is erased.',
  'Held replies awaiting delivery confirmation (kept up to 24 hours after delivery or 7 days if never delivered), 7-day diagnostic logs (viewable with /inspect), one-time model-preset change notices, and internal account activity and retention timestamps (last-active, notification opt-in/auto-disable, DM-reachability, and inactivity-grace dates) are operational state and are not included.',
];

export async function assembleAccountExport(
  prisma: PrismaClient,
  userId: string
): Promise<AccountExportData> {
  const userRow = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { ...PROFILE_SELECT, isSuperuser: true },
  });
  const { isSuperuser, ...user } = userRow;

  // The owner IS the admin, so the superuser's export includes the global
  // admin-settings row (config defaults, system settings, default-config
  // pointers — no secret material). Everyone else gets null.
  const adminSettings = isSuperuser
    ? await prisma.adminSettings.findUnique({ where: { id: ADMIN_SETTINGS_SINGLETON_ID } })
    : null;

  const personaRows = await sweep(c =>
    prisma.persona.findMany({ where: { ownerId: userId }, ...pageArgs(c) })
  );
  const personaIds = personaRows.map(persona => persona.id);
  const digestsByPersona = await fetchPersonaDigests(prisma, personaIds);
  const personas: ExportPersona[] = personaRows.map(persona => ({
    ...persona,
    digests: digestsByPersona.get(persona.id) ?? [],
  }));

  const characters = await fetchCharacters(prisma, userId);

  const filters = exportedRowFilters(personaIds);
  const conversationHistory = await sweep(cursor =>
    prisma.conversationHistory.findMany({
      where: filters.conversationHistory,
      ...pageArgs(cursor),
    })
  );

  // Embedding vectors are Unsupported("vector") columns — the Prisma client
  // never returns them, so no omit is needed for the "no embeddings" note.
  const memories = await sweep(cursor =>
    prisma.memory.findMany({
      where: filters.memory,
      omit: MEMORY_EXPORT_OMIT,
      ...pageArgs(cursor),
    })
  );

  const facts = await sweep(cursor =>
    prisma.memoryFact.findMany({
      where: filters.memoryFact,
      ...pageArgs(cursor),
    })
  );

  const pendingMemories = await sweep(cursor =>
    prisma.pendingMemory.findMany({
      where: { personaId: { in: personaIds } },
      omit: PENDING_MEMORY_EXPORT_OMIT,
      ...pageArgs(cursor),
    })
  );

  const shapesMappings = await sweep(cursor =>
    prisma.shapesPersonaMapping.findMany({
      where: { personaId: { in: personaIds } },
      ...pageArgs(cursor),
    })
  );

  const ancillary = await fetchAncillarySections(prisma, userId);

  const personalityDirectory = await buildPersonalityDirectory(prisma, characters, [
    ...conversationHistory.map(row => row.personalityId),
    ...memories.map(row => row.personalityId),
    ...facts.map(row => row.personalityId),
    ...pendingMemories.map(row => row.personalityId),
    ...ancillary.personalAliases.map(row => row.personalityId),
  ]);

  // command_events has no user FK (it keys on the loose Discord-snowflake
  // string, by design — see the schema comment), so this is the assembler's
  // first section keyed on the DISCORD id rather than the internal UUID
  // every other sweep above uses. `sweep`'s bound (`T extends { id: string }`)
  // is satisfied directly since CommandEvent has a uuid `id`.
  const commandEvents = await sweep(c =>
    prisma.commandEvent.findMany({ where: { userId: user.discordId }, ...pageArgs(c) })
  );

  return {
    meta: {
      exportedAt: new Date().toISOString(),
      formatVersion: 3,
      notes: EXPORT_NOTES,
    },
    profile: user,
    personas,
    characters,
    personalityDirectory,
    conversationHistory,
    memories,
    facts,
    pendingMemories,
    shapesMappings,
    commandEvents,
    adminSettings,
    ...ancillary,
  };
}
