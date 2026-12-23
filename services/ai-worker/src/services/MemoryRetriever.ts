/**
 * Memory Retriever
 *
 * Handles long-term memory queries, persona lookups, and memory deduplication logic.
 * Extracted from ConversationalRAGService for better modularity and testability.
 *
 * Uses PersonaResolver for consistent persona resolution with caching and auto-defaulting.
 */

import { type PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { type MemoryQueryOptions } from './PgvectorTypes.js';
import { resolveMemoryRetrievalParams } from './episodeSupersession.js';
import { channelBudgetForLimit } from './PgvectorChannelScoping.js';
import { AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import {
  getGuildMemberInfos,
  isEmptyGuildInfo,
} from '@tzurot/common-types/services/guildMemberInfoStore';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { formatMemoryTimestamp } from '@tzurot/common-types/utils/dateFormatting';
import { contentPreview } from '@tzurot/common-types/utils/logContentPreview';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { mayUsePast } from '@tzurot/common-types/utils/storedTurnMode';
import type {
  MemoryDocument,
  ConversationContext,
  ParticipantInfo,
  ParticipantPersona,
} from './ConversationalRAGTypes.js';
import {
  getOrCreatePersonaResolver,
  type PersonaPromptData,
  type PersonaResolver,
} from '@tzurot/identity';
import { attachOwnerTimezones } from './participantTimezones.js';

const logger = createLogger('MemoryRetriever');

/**
 * Result of memory retrieval including metadata
 */
export interface MemoryRetrievalResult {
  memories: MemoryDocument[];
  freshModeEnabled: boolean;
  /**
   * The resolved persona for this turn — present ONLY when LTM retrieval
   * actually ran. Undefined when retrieval was skipped (incognito, fresh mode,
   * memoryLimit 0, or no persona), so the fact-retrieval path (Phase 2 slice
   * 4a) inherits the exact same scope AND the same skip decisions from one
   * source of truth.
   */
  personaId?: string;
}

/**
 * Narrow seam for the fresh-mode fallback, asked only when the job carries no
 * turn mode: satisfied by RedisService. Injected (rather than importing the
 * redis singleton) so unit tests never touch a live connection; absent checker =
 * fresh treated as inactive.
 */
export interface FreshModeChecker {
  isFreshActive(userId: string, personalityId: string): Promise<boolean>;
}

/**
 * Decide whether a newly-seen sighting of an ALREADY-mapped resolvedPersonaId
 * should be skipped in favor of the existing entry — a legitimate dedup (the
 * SAME user seen under two different display names: persona name from DB
 * history vs Discord display name from extended context). Returns true to
 * keep `existingEntry` as-is; false means the caller should overwrite it with
 * `participant`'s data (better name available).
 */
function shouldSkipDuplicateParticipant(
  existingEntry: ParticipantInfo,
  participant: ParticipantPersona,
  resolvedPersonaId: string
): boolean {
  // These logs carry the resolvedPersonaId and name LENGTHS, never the names.
  // Two reasons, and the second is the load-bearing one:
  //   1. A personaName is sometimes the raw Discord display name (see this
  //      function's docblock), and `00-critical.md` § Logging (No PII) lists
  //      usernames.
  //   2. A personaName does not IDENTIFY anyone — two different users can share
  //      one, which is the whole reason this map is keyed by id. Logging a name
  //      as though it named a person reproduces, in the logs, the ambiguity the
  //      key change removes from the prompt. The id is the identifier.
  // Nothing diagnostic is lost: the tie-break below is decided ON the lengths.

  // Active speaker's name is authoritative — never displaced by a later sighting.
  if (existingEntry.isActive === true) {
    logger.debug(
      { resolvedPersonaId },
      `Skipping duplicate participant - active speaker takes precedence`
    );
    return true;
  }

  // Prefer shorter name (persona name "Lila" vs Discord display name "Lila
  // Shabbat Nachiel") — this heuristic works because persona names are
  // typically short.
  if (existingEntry.personaName.length <= participant.personaName.length && !participant.isActive) {
    logger.debug(
      {
        resolvedPersonaId,
        skippedNameLength: participant.personaName.length,
        keptNameLength: existingEntry.personaName.length,
      },
      `Skipping duplicate participant - preferring shorter name`
    );
    return true;
  }

  logger.debug(
    {
      resolvedPersonaId,
      removedNameLength: existingEntry.personaName.length,
      newNameLength: participant.personaName.length,
    },
    `Replacing duplicate participant with better name`
  );
  return false;
}

function applyRetrievalOptions(
  options: MemoryQueryOptions,
  retrievalOptions?: { limitOverride?: number; recordRetrieval?: boolean }
): MemoryQueryOptions {
  if (retrievalOptions === undefined) {
    return options;
  }
  return {
    ...options,
    ...(retrievalOptions.limitOverride !== undefined
      ? { limit: retrievalOptions.limitOverride }
      : {}),
    ...(retrievalOptions.recordRetrieval !== undefined
      ? { recordRetrieval: retrievalOptions.recordRetrieval }
      : {}),
  };
}

export class MemoryRetriever {
  private memoryManager?: PgvectorMemoryAdapter;
  private personaResolver: PersonaResolver;
  private freshChecker?: FreshModeChecker;

  constructor(
    private readonly prisma: PrismaClient,
    memoryManager?: PgvectorMemoryAdapter,
    personaResolver?: PersonaResolver,
    freshChecker?: FreshModeChecker
  ) {
    this.memoryManager = memoryManager;
    // When not provided, fall back to the process-shared, invalidation-subscribed
    // instance rather than a private one — a locally-constructed resolver would
    // never hear the persona-cache pub/sub events and could serve stale data.
    this.personaResolver = personaResolver ?? getOrCreatePersonaResolver(prisma);
    this.freshChecker = freshChecker;
  }

  /**
   * Calculate STM/LTM deduplication cutoff timestamp.
   *
   * Exact mode (history pre-pass ran — `stmLtmCutoffInputs` present): the
   * current-channel bound is the oldest SHIPPED message PLUS the buffer —
   * over-retrieving past the boundary so memories of DROPPED messages (whose
   * persistence lags their source) stay reachable; the selection-time ID
   * filter is the authoritative dedup, so over-retrieval cannot duplicate.
   * Refs/cross-channel keep the pessimistic minus-buffer bound (no shipped-id
   * plumbing for them). Nothing shipped and no refs → no cutoff: LTM covers
   * the whole range (the everything-truncated case).
   *
   * Legacy mode (no pre-pass — non-pipeline callers): pessimistic
   * oldest-FETCHED minus buffer, as before.
   */
  private calculateDeduplicationCutoff(context: ConversationContext): number | undefined {
    if (context.stmLtmCutoffInputs !== undefined) {
      const { oldestSelectedTs } = context.stmLtmCutoffInputs;
      const bounds: number[] = [];
      if (oldestSelectedTs !== undefined) {
        bounds.push(oldestSelectedTs + AI_DEFAULTS.STM_LTM_BUFFER_MS);
      }
      if (context.nonHistoryOldestTimestamp !== undefined) {
        bounds.push(context.nonHistoryOldestTimestamp - AI_DEFAULTS.STM_LTM_BUFFER_MS);
      }
      const cutoff = bounds.length > 0 ? Math.min(...bounds) : undefined;
      logger.info(
        {
          oldestSelectedTs:
            oldestSelectedTs !== undefined ? formatMemoryTimestamp(oldestSelectedTs) : undefined,
          nonHistoryOldestTimestamp:
            context.nonHistoryOldestTimestamp !== undefined
              ? formatMemoryTimestamp(context.nonHistoryOldestTimestamp)
              : undefined,
          excludeNewerThan: cutoff !== undefined ? formatMemoryTimestamp(cutoff) : 'none',
        },
        'STM/LTM dedup cutoff (exact mode — shipped-history boundary)'
      );
      return cutoff;
    }

    let excludeNewerThan: number | undefined = context.oldestHistoryTimestamp;

    if (excludeNewerThan !== undefined) {
      const originalTimestamp = excludeNewerThan;
      excludeNewerThan = excludeNewerThan - AI_DEFAULTS.STM_LTM_BUFFER_MS;

      logger.info(
        {
          oldestHistoryTimestamp: formatMemoryTimestamp(originalTimestamp),
          excludeNewerThan: formatMemoryTimestamp(excludeNewerThan),
          bufferMs: AI_DEFAULTS.STM_LTM_BUFFER_MS,
          historyMessageCount: context.conversationHistory?.length ?? 0,
        },
        'STM/LTM deduplication active - excluding memories newer than cutoff'
      );
    } else {
      logger.warn(
        {
          hasConversationHistory: context.conversationHistory !== undefined,
          historyMessageCount: context.conversationHistory?.length ?? 0,
        },
        'No oldestHistoryTimestamp - STM/LTM deduplication DISABLED. ' +
          'Recent memories may duplicate conversation history content.'
      );
    }

    return excludeNewerThan;
  }

  /**
   * Log retrieved memory CANDIDATES with ID, score, timestamp, and truncated
   * content. This list is the PRE-FILTER over-fetch set: it runs before
   * supersession filtering and budget selection, so rows here can be dropped
   * from the prompt afterwards — the CANDIDATES label keeps a debug reader
   * from mistaking it for the shipped memory set.
   */
  private logRetrievedMemories(memories: MemoryDocument[], personalityName: string): void {
    if (memories.length === 0) {
      logger.debug(
        { reason: this.memoryManager !== undefined ? 'no memories found' : 'memory disabled' },
        'No memory retrieval'
      );
      return;
    }

    logger.info(
      { candidateCount: memories.length, personalityName },
      'Retrieved memory CANDIDATES (pre-filter over-fetch set)'
    );

    memories.forEach((doc, idx) => {
      const id = typeof doc.metadata?.id === 'string' ? doc.metadata.id : 'unknown';
      const score = typeof doc.metadata?.score === 'number' ? doc.metadata.score : 0;
      const createdAt = doc.metadata?.createdAt;
      const timestamp =
        createdAt !== undefined && createdAt !== null ? formatMemoryTimestamp(createdAt) : null;

      logger.info(
        {
          memoryIndex: idx + 1,
          memoryId: id,
          score: Number(score.toFixed(3)),
          timestamp: timestamp ?? 'unknown',
          contentPreview: contentPreview(doc.pageContent, 120),
          contentLength: doc.pageContent.length,
        },
        'Memory CANDIDATE (pre-filter)'
      );
    });
  }

  /**
   * Retrieve and log relevant memories from vector store
   *
   * @param configOverrides - Cascade-resolved values for memoryLimit and
   *   memoryScoreThreshold. These come from the config cascade (with
   *   AI_DEFAULTS as the fallback), NOT the retired LlmConfig columns.
   */
  async retrieveRelevantMemories(
    personality: LoadedPersonality,
    userMessage: string,
    context: ConversationContext,
    configOverrides?: ResolvedConfigOverrides,
    retrievalOptions?: { limitOverride?: number; recordRetrieval?: boolean }
  ): Promise<MemoryRetrievalResult> {
    // Incognito (anonymous chime-in/random) — skip LTM retrieval entirely (no
    // past memories injected). The personal-vs-incognito decision was resolved
    // once in buildConversationContext; absent (test contexts) reads as personal,
    // so a personal summon reads memories.
    if (context.summonAnonymity?.kind === 'incognito') {
      logger.info(
        { userId: context.userId, personalityId: personality.id },
        'Incognito mode - skipping LTM retrieval'
      );
      return { memories: [], freshModeEnabled: false };
    }

    // Fresh mode (user-toggled Redis session, specific-or-global) — skip
    // retrieval but continue saving memories. Checked before persona
    // resolution so an active session short-circuits the extra queries.
    // The job's turn mode answers first; the store is read only without one.
    const freshModeEnabled =
      context.turnMode !== undefined
        ? !mayUsePast(context.turnMode)
        : ((await this.freshChecker?.isFreshActive(context.userId, personality.id)) ?? false);
    if (freshModeEnabled) {
      logger.info(
        {
          userId: context.userId,
          personalityId: personality.id,
          personalityName: personality.name,
        },
        '[MemoryRetriever] Fresh mode enabled - skipping LTM retrieval (memories still being saved)'
      );
      return { memories: [], freshModeEnabled: true };
    }

    const excludeNewerThan = this.calculateDeduplicationCutoff(context);

    // Resolve user's personaId for this personality using PersonaResolver
    const personaResult = await this.personaResolver.resolveForMemory(
      context.userId,
      personality.id
    );

    if (personaResult === null) {
      logger.warn(
        { userId: context.userId, personalityName: personality.name },
        'No persona found, skipping memory retrieval'
      );
      return { memories: [], freshModeEnabled: false };
    }

    const { personaId } = personaResult;

    // Memory retrieval params come from the config cascade, which resolves from
    // a hardcoded 0.5/20 baseline (HARDCODED_CONFIG_DEFAULTS) so a value is
    // ALWAYS present whenever the cascade is active — i.e. every production
    // request. AI_DEFAULTS (the same 0.5/20) is the fallback only for
    // cascade-inactive callers (tests/legacy).
    const { effectiveMemoryLimit, effectiveScoreThreshold, shareLtmAcrossPersonalities } =
      resolveMemoryRetrievalParams(configOverrides);

    // memoryLimit: 0 means "LTM retrieval disabled" (the schema documents it;
    // same off-semantics as maxImages: 0). Return here rather than passing
    // limit: 0 downstream — PgvectorQueryBuilder treats a non-positive limit
    // as "use the default" and would silently retrieve memories anyway.
    // personaId is deliberately OMITTED, like every other skip branch: the
    // fact-retrieval path gates on it, so facts (distilled memories) stay
    // suppressed together with the memories they derive from — full parity
    // with the fresh-mode skip.
    if (effectiveMemoryLimit === 0) {
      logger.info(
        { userId: context.userId, personalityId: personality.id },
        '[MemoryRetriever] memoryLimit is 0 - skipping LTM retrieval (memories still being saved)'
      );
      return { memories: [], freshModeEnabled: false };
    }

    const memoryQueryOptions: MemoryQueryOptions = applyRetrievalOptions(
      {
        personaId,
        personalityId: shareLtmAcrossPersonalities ? undefined : personality.id,
        sessionId: context.sessionId,
        limit: effectiveMemoryLimit,
        scoreThreshold: effectiveScoreThreshold,
        excludeNewerThan,
      },
      retrievalOptions
    );

    // Add channel IDs for scoped retrieval if user referenced channels
    if (context.referencedChannels && context.referencedChannels.length > 0) {
      memoryQueryOptions.channelIds = context.referencedChannels.map(c => c.channelId);
      if (
        retrievalOptions?.limitOverride !== undefined &&
        retrievalOptions.limitOverride > effectiveMemoryLimit
      ) {
        // Over-fetch: fix the channel pass at the BASE limit's budget (the
        // waterfall's own formula) so the extra slots all go to global backfill.
        memoryQueryOptions.channelBudgetOverride = channelBudgetForLimit(effectiveMemoryLimit);
      }
      logger.debug(
        {
          channelCount: memoryQueryOptions.channelIds.length,
          channelIds: memoryQueryOptions.channelIds,
        },
        'Using channel-scoped memory retrieval'
      );
    }

    const relevantMemories = await this.runMemoryQuery(userMessage, memoryQueryOptions);

    this.logRetrievedMemories(relevantMemories, personality.name);

    return { memories: relevantMemories, freshModeEnabled: false, personaId };
  }

  /**
   * Stamp surviving memories after post-retrieval filtering/trimming.
   */
  stampRetrievedMemories(documents: MemoryDocument[]): void {
    this.memoryManager?.stampRetrievedMemories(documents);
  }

  /**
   * Run the vector query, dispatching channel-scoped vs plain retrieval.
   * Returns empty when no memory manager is configured.
   *
   * Storage→RAG boundary: `queryMemories*` returns `PgvectorMemoryDocument[]`
   * (wider `metadata?: Record<string, unknown>`), assigned here into the
   * RAG-layer `MemoryDocument[]` shape (narrower typed metadata). The two
   * are structurally compatible because all RAG-layer metadata fields are
   * optional — see `PgvectorTypes.ts` for the change-together invariant.
   */
  private async runMemoryQuery(
    userMessage: string,
    options: MemoryQueryOptions
  ): Promise<MemoryDocument[]> {
    if (this.memoryManager === undefined) {
      return [];
    }
    const channelScoped = options.channelIds !== undefined && options.channelIds.length > 0;
    return channelScoped
      ? this.memoryManager.queryMemoriesWithChannelScoping(userMessage, options)
      : this.memoryManager.queryMemories(userMessage, options);
  }

  /**
   * Get ALL participant personas from conversation
   * Returns a Map of resolvedPersonaId (UUID) -> ParticipantInfo for all users
   * in the conversation. Keyed by id, not name, so two different users who
   * share a persona name both survive into the map (see the key-choice
   * comment at the Map's declaration below for why).
   *
   * The map includes:
   * - personaName: The display name to render for this participant
   * - content: User's persona description
   * - isActive: Whether this is the current speaker
   * - personaId: UUID for ID binding in chat_log
   * - guildInfo: Optional guild-specific info (roles, color, join date)
   *   - Active speaker: from activePersonaGuildInfo
   *   - Other participants: from participantGuildInfo (when extended context is enabled)
   *
   * Contract: `participant.personaId` is always either a valid
   * UUID (DB history or resolved extended context) or the empty-string
   * sentinel (unresolvable extended-context participant). The legacy
   * `discord:XXXX` placeholder format is resolved or stripped by the shared
   * `resolveExtendedContextPersonaIds`, which this service runs in
   * `ContextAssembler.mergeExtendedContext` before the context reaches the
   * pipeline — this retriever never sees the placeholder form.
   *
   * @param context - Conversation context with participants
   * @param personalityId - Personality ID for resolving per-personality persona overrides
   */
  async getAllParticipantPersonas(
    context: ConversationContext,
    personalityId: string
  ): Promise<Map<string, ParticipantInfo>> {
    // Keyed by resolvedPersonaId (a UUID). Two DIFFERENT users can share a
    // personaName (e.g. two Discord accounts both named "Alice") — keying by
    // name would collide them into one map entry and silently drop one human
    // from the <participants> block while chat_log from_id still points at
    // their (now-vanished) participant id. The SAME user can also legitimately
    // appear more than once under this key with different display names
    // (persona name from DB history vs Discord display name from extended
    // context) — that case is a genuine dedup, handled by the
    // name-preference heuristic below. The key (and therefore the
    // participant) is never displaced: the winning sighting supplies the
    // WHOLE replacement entry, including its own guildInfo — see
    // MemoryRetriever.test.ts for the pin on the losing sighting's guildInfo
    // being discarded rather than merged.
    const personaMap = new Map<string, ParticipantInfo>();
    // resolvedPersonaId -> owning human, so the persisted guild-info fallback
    // below can key on the person rather than the costume.
    // Set only after the null-persona `continue`, so the value is always a
    // string; `.get()` still yields `string | undefined` for a missing key.
    const ownerByPersonaId = new Map<string, string>();

    if (!context.participants || context.participants.length === 0) {
      logger.debug('No participants provided in context');
      return personaMap;
    }

    logger.debug({ count: context.participants.length }, 'Fetching participant content');

    // Fetch content for each participant
    for (const participant of context.participants) {
      // Contract: personaId is always a UUID (from DB history
      // or resolved extended context) OR the empty string sentinel (for
      // extended-context messages whose author couldn't be resolved to a
      // registered persona). resolveToUuid is now a UUID-or-null guard —
      // extended-context identity resolution already happened upstream in
      // `ContextAssembler.mergeExtendedContext`, via the shared
      // `resolveExtendedContextPersonaIds`.
      const resolvedPersonaId = await this.personaResolver.resolveToUuid(
        participant.personaId,
        personalityId
      );

      // Non-UUID personaId (including the '' sentinel) means we can't
      // include this participant's persona content in the prompt. The
      // message text itself stays in context with display-name attribution —
      // we just don't inject persona content for this participant.
      if (resolvedPersonaId === null) {
        logger.debug(
          { personaId: participant.personaId },
          `Participant has no resolvable persona — skipping`
        );
        continue;
      }

      // Check if this SAME resolved personaId already has an entry (a real
      // dedup — the same user seen under two different display names).
      // Prefer: active speaker's name > persona name (from DB) > Discord display name
      const existingEntry = personaMap.get(resolvedPersonaId);
      if (
        existingEntry !== undefined &&
        shouldSkipDuplicateParticipant(existingEntry, participant, resolvedPersonaId)
      ) {
        continue;
      }

      const personaData = await this.getPersonaData(resolvedPersonaId);
      if (personaData === null) {
        // Truly no persona record found — can't include without identity data.
        // Warn so missing records don't stay silent.
        logger.warn(
          { resolvedPersonaId },
          `No persona record for participant — omitting from prompt`
        );
        continue;
      }

      // Note: empty content is allowed. Identity (name, pronouns, guild info)
      // is still valuable to the LLM even without a bio. Dropping an active
      // participant for empty content was the root of an incident where new
      // users whose persona had no bio text were entirely missing from the
      // <participants> section of the human message's volatile prefix.
      if (personaData.content.length === 0) {
        logger.warn(
          {
            resolvedPersonaId,
            isActive: participant.isActive,
          },
          `Persona has empty content — including with identity fields only`
        );
      }

      // Include guild info:
      // - For active speaker: use activePersonaGuildInfo (from triggering message)
      // - For other participants: look up in participantGuildInfo (from extended context)
      // Keys in participantGuildInfo are persona UUIDs. The bot-client fetcher
      // builds the map under pre-resolution keys; the shared
      // `resolveExtendedContextPersonaIds` remaps them to UUIDs in the worker,
      // called from ContextAssembler.mergeExtendedContext. The resolved id is
      // therefore the lookup key.
      let guildInfo;
      if (participant.isActive) {
        guildInfo = context.activePersonaGuildInfo;
      } else if (context.participantGuildInfo) {
        guildInfo = context.participantGuildInfo[resolvedPersonaId];
      }

      personaMap.set(resolvedPersonaId, {
        personaName: participant.personaName,
        preferredName: personaData.preferredName ?? undefined,
        pronouns: personaData.pronouns ?? undefined,
        content: personaData.content,
        isActive: participant.isActive,
        personaId: resolvedPersonaId, // Use resolved UUID for ID binding
        guildInfo,
      });
      ownerByPersonaId.set(resolvedPersonaId, personaData.ownerId);

      // The persona bio is user-authored self-description — never logged.
      // resolvedPersonaId correlates to the DB row when the content matters.
      logger.debug(
        {
          resolvedPersonaId,
          contentLength: personaData.content.length,
        },
        'Loaded persona'
      );
    }

    await attachOwnerTimezones(personaMap, ownerByPersonaId, this.prisma);
    await this.applyStoredGuildInfo(personaMap, ownerByPersonaId, context.serverId);

    return personaMap;
  }

  /**
   * Fill in `guildInfo` for participants this turn's Discord fetch did not
   * observe, from the last-known value persisted by an earlier turn.
   *
   * This is the whole point of the store: `<participants>` is the most
   * cache-sensitive block in the prompt, and a participant whose roster seat
   * comes from DB history while their guild metadata comes from a shorter
   * per-turn fetch would otherwise gain and lose three lines of role metadata
   * as the fetch window slid past them — evicting every cached byte below.
   *
   * Runs as a single batched pass after the map is built rather than inside
   * the loop, so the fallback costs one query per turn regardless of roster
   * size.
   */
  private async applyStoredGuildInfo(
    personaMap: Map<string, ParticipantInfo>,
    ownerByPersonaId: Map<string, string>,
    guildId: string | undefined
  ): Promise<void> {
    if (guildId === undefined || guildId === '') {
      return;
    }

    // An observation with no facts in it renders as nothing, exactly like an
    // absent one — so both are "unobserved" here. Treating only `undefined` as
    // missing would leave the `{ roles: [] }` that a null `msg.member`
    // produces looking like a real observation, and the flicker would survive.
    const needsFallback = [...personaMap.entries()].filter(
      ([, info]) => info.guildInfo === undefined || isEmptyGuildInfo(info.guildInfo)
    );
    if (needsFallback.length === 0) {
      return;
    }

    const ownerIds = needsFallback
      .map(([personaId]) => ownerByPersonaId.get(personaId))
      .filter((id): id is string => id !== undefined);
    const stored = await getGuildMemberInfos(this.prisma, guildId, ownerIds);
    if (stored.size === 0) {
      return;
    }

    for (const [personaId, info] of needsFallback) {
      const ownerId = ownerByPersonaId.get(personaId);
      const fallback = ownerId !== undefined ? stored.get(ownerId) : undefined;
      if (fallback !== undefined) {
        personaMap.set(personaId, { ...info, guildInfo: fallback });
      }
    }
  }

  /**
   * Get structured persona data by personaId
   * Delegates to PersonaResolver for consistent data lookup
   */
  async getPersonaData(personaId: string): Promise<PersonaPromptData | null> {
    return this.personaResolver.getPersonaForPrompt(personaId);
  }

  /**
   * Resolve user's persona for memory operations (LTM storage/retrieval)
   * Exposes PersonaResolver's resolution for external callers.
   *
   * @param discordUserId - The user's Discord ID (snowflake)
   * @param personalityId - The personality UUID
   * @returns Object with personaId, or null if not found
   */
  async resolvePersonaForMemory(
    discordUserId: string,
    personalityId: string
  ): Promise<{ personaId: string } | null> {
    return this.personaResolver.resolveForMemory(discordUserId, personalityId);
  }
}
