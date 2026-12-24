/**
 * Prisma-backed DB queries and pure row mappers for `rebuildPromptSample.ts`.
 *
 * Keeps all SQL queries, owner resolution, privacy filtering, and optional
 * embedding retrieval behind a narrow `RebuildQueryDeps` seam so the rebuild
 * script's orchestration and privacy gates are fully unit-testable without a
 * live Postgres instance.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import type { SystemSettings } from '@tzurot/common-types/schemas/api/systemSettings';
import { leavesTraceSql } from '@tzurot/common-types/services/storedTurnModeSql';
import { leavesNoTrace } from '@tzurot/common-types/utils/storedTurnMode';
import { LocalEmbeddingService } from '@tzurot/embeddings';
import { PersonalityService } from '@tzurot/identity';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import type { FactForPrompt, MemoryDocument, ParticipantInfo } from '../ConversationalRAGTypes.js';
import { PrismaContextDataSource } from '../context/PrismaContextDataSource.js';
import { PgvectorMemoryAdapter } from '../PgvectorMemoryAdapter.js';
import { FactStore } from '../extraction/FactStore.js';
import { FactRetriever } from '../FactRetriever.js';
import type { VoiceEnrichmentDataSource } from './voiceArms.js';

const MEMORY_LIMIT = 10;
const MAX_CANDIDATE_FETCH = 500;
/** Lower time-window bound (seconds before sample turn createdAt) when matching `--from-sample` triggers. */
export const SAMPLE_TRIGGER_LOOKBACK_SECONDS = 300;

export interface RebuildSystemSettings {
  realMessagesEnabled: boolean;
  headerSpoofNeutralizeEnabled: boolean;
  rosterBlurbEnabled: boolean;
  recentDaysDigestEnabled: boolean;
  recentDaysDigestForEveryone: boolean;
  recentDaysDigestPersonalities: readonly string[];
  characterMemorySwitches: SystemSettings['characterMemorySwitches'];
}

export interface OwnerContext {
  internalUserId: string;
  username: string;
  timezone: string;
  ownerPersonaIds: Set<string>;
}

export interface HistoryDbRow {
  id: string;
  channel_id: string;
  guild_id: string | null;
  persona_id: string;
  personality_id: string;
  role: string;
  content: string;
  created_at: Date;
  discord_message_id: string[];
  message_metadata: unknown;
  token_count: number | null;
  persona_name: string;
  persona_preferred_name: string | null;
  personality_name: string;
  personality_slug: string;
}

export interface PersonaDbRow {
  id: string;
  name: string;
  preferred_name: string | null;
  pronouns: string | null;
  content: string;
}

export interface RebuildQueryDeps {
  resolveOwner(ownerDiscordId: string): Promise<OwnerContext>;
  fetchHistoryCandidates(opts: {
    ownerPersonaIds: Set<string>;
    days: number;
    personalitySlugs?: string[];
    limit: number;
  }): Promise<HistoryDbRow[]>;
  fetchTriggerForSampleTurn(opts: {
    channelId: string;
    createdAt: Date;
    ownerPersonaIds: Set<string>;
    personalityId?: string;
  }): Promise<HistoryDbRow | null>;
  fetchPriorWindow(opts: {
    channelId: string;
    beforeCreatedAt: Date;
    beforeId: string;
    limit: number;
  }): Promise<HistoryDbRow[]>;
  fetchParticipantPersonas(personaIds: string[]): Promise<Map<string, PersonaDbRow>>;
  loadPersonality(personalityId: string): Promise<LoadedPersonality | null>;
  retrieveContextMemory?: (opts: {
    searchQuery: string;
    personaId: string;
    personalityId: string;
  }) => Promise<{ memories: MemoryDocument[]; facts: FactForPrompt[] }>;
  dataSource: VoiceEnrichmentDataSource;
  getRebuildSettings: () => RebuildSystemSettings;
  /** Stops the embedding worker thread, which otherwise keeps the process alive. */
  dispose(): Promise<void>;
}

/**
 * Privacy gate for `conversation_history` mode: returns true when ANY
 * `role = 'user'` row in the prior window belongs to a persona outside the
 * owner's own persona set.
 */
export function hasNonOwnerUserRow(
  rows: readonly Pick<HistoryDbRow, 'role' | 'persona_id'>[],
  ownerPersonaIds: ReadonlySet<string>
): boolean {
  return rows.some(
    row => row.role.toLowerCase() === 'user' && !ownerPersonaIds.has(row.persona_id)
  );
}

/**
 * Trace gate: returns true when ANY row's stored turn mode says it leaves no
 * trace. Unmarked rows (null mode) do not count.
 */
export function hasNoTraceRow(rows: readonly Pick<HistoryDbRow, 'message_metadata'>[]): boolean {
  return rows.some(row => leavesNoTrace(row.message_metadata));
}

export function toStructuredHistoryEntry(row: HistoryDbRow): StructuredHistoryEntry {
  return {
    id: row.id,
    discordMessageId: row.discord_message_id,
    role: row.role,
    content: row.content,
    createdAt: new Date(row.created_at).toISOString(),
    personaId: row.persona_id,
    personaName: row.persona_preferred_name ?? row.persona_name,
    tokenCount: row.token_count ?? undefined,
    messageMetadata: row.message_metadata ?? undefined,
    personalityId: row.personality_id,
    personalityName: row.personality_name,
  };
}

export function toParticipantInfoMap(
  personas: Map<string, PersonaDbRow>,
  activePersonaId: string
): Map<string, ParticipantInfo> {
  const result = new Map<string, ParticipantInfo>();
  for (const [id, row] of personas.entries()) {
    result.set(id, {
      personaId: row.id,
      personaName: row.name,
      preferredName: row.preferred_name ?? undefined,
      pronouns: row.pronouns ?? undefined,
      content: row.content,
      isActive: row.id === activePersonaId,
    });
  }
  return result;
}

async function createMemoryRetriever(prisma: PrismaClient): Promise<{
  retrieve: NonNullable<RebuildQueryDeps['retrieveContextMemory']>;
  dispose: () => Promise<void>;
}> {
  const embeddings = new LocalEmbeddingService();
  const ok = await embeddings.initialize();
  if (!ok) {
    // initialize() can fail after the worker thread was started, so stop it before throwing.
    await embeddings.shutdown();
    throw new Error('Local embedding model failed to initialize — pass --skip-embeddings to skip.');
  }
  const adapter = new PgvectorMemoryAdapter(prisma, embeddings);
  const factRetriever = new FactRetriever(new FactStore(prisma, embeddings));
  return {
    retrieve: async ({ searchQuery, personaId, personalityId }) => {
      const [memories, rawFacts] = await Promise.all([
        adapter.queryMemories(searchQuery, { personaId, personalityId, limit: MEMORY_LIMIT }),
        factRetriever.retrieveFacts(searchQuery, personalityId, personaId),
      ]);
      return {
        memories,
        facts: rawFacts.map(fact => ({
          id: fact.id,
          statement: fact.statement,
          personalityId: fact.personalityId,
          personalityName: fact.personalityName,
        })),
      };
    },
    dispose: () => embeddings.shutdown(),
  };
}

const HISTORY_SELECT = Prisma.sql`
  SELECT ch.id, ch.channel_id, ch.guild_id, ch.role, ch.content, ch.created_at,
         ch.persona_id, ch.personality_id, ch.discord_message_id,
         ch.message_metadata, ch.token_count,
         per.name AS persona_name, per.preferred_name AS persona_preferred_name,
         p.name AS personality_name, p.slug AS personality_slug
  FROM conversation_history ch
  JOIN personas per ON per.id = ch.persona_id
  JOIN personalities p ON p.id = ch.personality_id
`;

async function resolveOwnerFromDb(
  prisma: PrismaClient,
  ownerDiscordId: string
): Promise<OwnerContext> {
  const users = await prisma.$queryRaw<{ id: string; username: string; timezone: string | null }[]>`
    SELECT id, username, timezone FROM users WHERE discord_id = ${ownerDiscordId}
  `;
  const user = users[0];
  if (user === undefined) {
    throw new Error('No user row found for supplied --owner Discord id.');
  }
  const personas = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM personas WHERE owner_id = ${user.id}::uuid
  `;
  if (personas.length === 0) {
    throw new Error('Supplied --owner user owns no personas — nothing is rebuildable.');
  }
  return {
    internalUserId: user.id,
    username: user.username,
    timezone: user.timezone ?? 'UTC',
    ownerPersonaIds: new Set(personas.map(p => p.id)),
  };
}

function joinUuidList(ids: Iterable<string>): Prisma.Sql {
  return Prisma.join([...ids].map(id => Prisma.sql`${id}::uuid`));
}

async function fetchHistoryCandidatesFromDb(
  prisma: PrismaClient,
  params: Parameters<RebuildQueryDeps['fetchHistoryCandidates']>[0]
): Promise<HistoryDbRow[]> {
  if (params.ownerPersonaIds.size === 0) {
    return [];
  }
  const fetchCap = Math.min(Math.max(params.limit * 4, params.limit), MAX_CANDIDATE_FETCH);
  const slugFilter =
    params.personalitySlugs !== undefined && params.personalitySlugs.length > 0
      ? Prisma.sql`AND p.slug IN (${Prisma.join(params.personalitySlugs)})`
      : Prisma.empty;
  return prisma.$queryRaw<HistoryDbRow[]>`
    ${HISTORY_SELECT}
    WHERE ch.role = 'user'
      AND ch.deleted_at IS NULL
      AND ch.persona_id IN (${joinUuidList(params.ownerPersonaIds)})
      AND ch.created_at >= now() - make_interval(days => ${params.days})
      AND ${leavesTraceSql('ch.message_metadata')}
      ${slugFilter}
      AND EXISTS (
        SELECT 1 FROM conversation_history reply
        WHERE reply.channel_id = ch.channel_id
          AND reply.personality_id = ch.personality_id
          AND reply.role = 'assistant'
          AND reply.deleted_at IS NULL
          AND reply.created_at > ch.created_at
      )
    ORDER BY ch.created_at DESC, ch.id DESC
    LIMIT ${fetchCap}
  `;
}

export async function fetchTriggerForSampleTurnFromDb(
  prisma: PrismaClient,
  params: Parameters<RebuildQueryDeps['fetchTriggerForSampleTurn']>[0]
): Promise<HistoryDbRow | null> {
  if (params.ownerPersonaIds.size === 0) {
    return null;
  }
  const earliestCreatedAt = new Date(
    params.createdAt.getTime() - SAMPLE_TRIGGER_LOOKBACK_SECONDS * 1000
  );
  const personalityFilter =
    params.personalityId !== undefined
      ? Prisma.sql`AND ch.personality_id = ${params.personalityId}::uuid`
      : Prisma.empty;
  // No trace filter here on purpose: with LIMIT 1 it would hand back an earlier
  // turn as the trigger. The caller checks the returned row instead.
  const rows = await prisma.$queryRaw<HistoryDbRow[]>`
    ${HISTORY_SELECT}
    WHERE ch.channel_id = ${params.channelId}
      AND ch.role = 'user'
      AND ch.deleted_at IS NULL
      AND ch.persona_id IN (${joinUuidList(params.ownerPersonaIds)})
      AND ch.created_at <= ${params.createdAt}
      AND ch.created_at >= ${earliestCreatedAt}
      ${personalityFilter}
    ORDER BY ch.created_at DESC, ch.id DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

async function fetchPriorWindowFromDb(
  prisma: PrismaClient,
  params: Parameters<RebuildQueryDeps['fetchPriorWindow']>[0]
): Promise<HistoryDbRow[]> {
  const rows = await prisma.$queryRaw<HistoryDbRow[]>`
    ${HISTORY_SELECT}
    WHERE ch.channel_id = ${params.channelId}
      AND ch.deleted_at IS NULL
      AND (ch.created_at, ch.id) < (${params.beforeCreatedAt}, ${params.beforeId}::uuid)
    ORDER BY ch.created_at DESC, ch.id DESC
    LIMIT ${params.limit}
  `;
  return rows.reverse();
}

async function fetchParticipantPersonasFromDb(
  prisma: PrismaClient,
  personaIds: string[]
): Promise<Map<string, PersonaDbRow>> {
  const unique = [...new Set(personaIds.filter(id => id.length > 0))];
  if (unique.length === 0) {
    return new Map();
  }
  const rows = await prisma.$queryRaw<PersonaDbRow[]>`
    SELECT id, name, preferred_name, pronouns, content
    FROM personas
    WHERE id IN (${joinUuidList(unique)})
  `;
  return new Map(rows.map(row => [row.id, row]));
}

export async function createPrismaRebuildQueryDeps(
  prisma: PrismaClient,
  skipEmbeddings: boolean
): Promise<RebuildQueryDeps> {
  const dataSource = new PrismaContextDataSource(prisma);
  const personalityService = new PersonalityService(prisma);
  const personalityCache = new Map<string, LoadedPersonality | null>();
  const memory = skipEmbeddings ? undefined : await createMemoryRetriever(prisma);

  return {
    dataSource,
    getRebuildSettings: () => ({
      realMessagesEnabled: getSystemSetting('realMessagesEnabled') === true,
      headerSpoofNeutralizeEnabled: getSystemSetting('headerSpoofNeutralizeEnabled') === true,
      rosterBlurbEnabled: getSystemSetting('rosterBlurbEnabled') === true,
      recentDaysDigestEnabled: getSystemSetting('recentDaysDigestEnabled') === true,
      recentDaysDigestForEveryone: getSystemSetting('recentDaysDigestForEveryone') === true,
      recentDaysDigestPersonalities: getSystemSetting('recentDaysDigestPersonalities'),
      characterMemorySwitches: getSystemSetting('characterMemorySwitches'),
    }),
    resolveOwner: ownerDiscordId => resolveOwnerFromDb(prisma, ownerDiscordId),
    fetchHistoryCandidates: params => fetchHistoryCandidatesFromDb(prisma, params),
    fetchTriggerForSampleTurn: params => fetchTriggerForSampleTurnFromDb(prisma, params),
    fetchPriorWindow: params => fetchPriorWindowFromDb(prisma, params),
    fetchParticipantPersonas: personaIds => fetchParticipantPersonasFromDb(prisma, personaIds),
    async loadPersonality(personalityId: string): Promise<LoadedPersonality | null> {
      if (personalityCache.has(personalityId)) {
        return personalityCache.get(personalityId) ?? null;
      }
      const loaded = await personalityService.loadPersonality(personalityId);
      personalityCache.set(personalityId, loaded);
      return loaded;
    },
    retrieveContextMemory: memory?.retrieve,
    async dispose() {
      await memory?.dispose();
    },
  };
}
