/**
 * AccountDeletionService
 *
 * Full-account erasure (the privacy policy's delete-everything right) and
 * its preview. The FK graph does almost all the work: a single
 * `user.delete()` cascades personas → conversation history/memories/facts,
 * owned personalities → their history/memories/facts/aliases/settings, and
 * every user-FK table (keys, credentials, jobs, feedback, deliveries,
 * mappings). The service adds the sweeps the graph can't express:
 *
 *   - facts ABOUT the user living under other personas' scopes, matched
 *     case-insensitively by entity tag (model-produced free text), sparing
 *     a matching tag when the fact sits under another user's persona and
 *     that user goes by the same name (username, persona name, or preferred
 *     name)
 *   - pending_memories (loose refs, no FK) in both arms: the user's
 *     personas AND their owned personalities
 *   - llm_diagnostic_logs keyed by the loose Discord-ID string
 *
 * Owned characters that OTHER users have data with are re-homed to the
 * Orphaned-Characters sentinel so other people's conversations and memories
 * survive; unused owned characters cascade with the account. Everything runs
 * in ONE transaction with constraints deferred, so a mid-flight failure leaves
 * the account fully intact.
 */

import {
  ACCOUNT_DELETE_CONFIRMATION_PHRASE,
  type OwnedCharacterImpactSchema,
} from '@tzurot/common-types/schemas/api/account';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { buildNormalizedAccountNames } from '@tzurot/common-types/utils/erasedEntityNames';
import {
  cutAuthorQuotesAfterCommit,
  stripAuthorQuotesInTx,
  type ConversationSyncEditHooks,
  type StrippedAuthorQuotes,
} from '@tzurot/conversation-history';
import type { z } from 'zod';
import {
  findTalkedPersonalityIds,
  recordErasedEntitySuppression,
  sweepFactsByEntityTags,
} from './accountDeletionFactSweep.js';
import { ensureOrphanSentinel } from './OrphanSentinelBootstrap.js';
import { countCrossUserReach } from './retention/crossUserReach.js';
import { isStillEligibleForPurge } from './retention/eligibility.js';
import { recordPurgeSuccess } from './retention/purgeAudit.js';
import { reHomeCrossUserCharacters } from './retention/reHome.js';

const logger = createLogger('AccountDeletionService');

/** The cascade is a single statement, but the pre-sweeps and counts make the
 *  transaction non-trivial; Prisma's 5s default has no headroom. */
export const DELETION_TX_TIMEOUT_MS = 60_000;

type OwnedCharacterImpact = z.infer<typeof OwnedCharacterImpactSchema>;

/**
 * Erasure mode. Both modes re-home owned characters with cross-user reach to
 * the Orphaned-Characters sentinel while deleting unused characters and all of
 * the departing user's own data. `retention` stamps `originalOwnerDiscordId`
 * and keeps `closedToNewUsers: false` (so a returning user can reclaim them);
 * `self-serve` leaves `originalOwnerDiscordId: null` and sets
 * `closedToNewUsers: true` (closed to new users, no Discord ID retained).
 */
export type AccountDeletionMode = 'self-serve' | 'retention';

export interface AccountDeletePreview {
  confirmationPhrase: typeof ACCOUNT_DELETE_CONFIRMATION_PHRASE;
  ownedCharacters: OwnedCharacterImpact[];
  counts: {
    personas: number;
    characters: number;
    conversationMessages: number;
    memories: number;
    facts: number;
  };
  hasActiveExport: boolean;
}

export interface AccountDeletionSummary {
  personas: number;
  characters: number;
  conversationMessages: number;
  memories: number;
  facts: number;
  /** Tag-sweep removals across ALL scopes (overlaps `facts` where a fact is
   *  both persona-scoped and tagged; the sweep runs first). */
  factsSweptByTag: number;
  pendingMemories: number;
  diagnosticLogs: number;
  commandEvents: number;
  characterNames: string[];
  /** Names of owned shared characters kept on the holding account instead of deleted. */
  keptCharacterNames: string[];
  /** Characters re-homed to the orphan sentinel instead of deleted (both modes). */
  charactersReHomed: number;
  /** Post-transaction cleanup inputs for the route — never serialized out. */
  characterSlugs: string[];
  characterIds: string[];
  reHomedCharacterIds: string[];
  clearedChannelIds: string[];
  feedbackMessageIds: string[];
  /** The `retention_purge_log` row this erasure wrote, so the caller can settle
   *  its off-DB reconciliation status. Null for self-serve, which is not audited
   *  through the retention ledger (the user asked for it; there is no cohort). */
  auditLogId: string | null;
}

/** Thrown when a deletion reaches the service for a superuser account —
 *  the route pre-checks and 403s, this is the defense-in-depth backstop. */
export class SuperuserDeletionError extends Error {
  constructor() {
    super('Superuser accounts cannot be deleted (they own the global characters)');
    this.name = 'SuperuserDeletionError';
  }
}

/**
 * Thrown INSIDE the erasure transaction when a retention target no longer
 * satisfies the eligibility predicate (D4's TOCTOU close) — they became active
 * between the preview that selected them and this purge. Throwing is what rolls
 * the transaction back; the caller translates it into a skip, not an error.
 */
export class RetentionIneligibleError extends Error {
  constructor() {
    super('User is no longer purge-eligible (activity since the cohort was selected)');
    this.name = 'RetentionIneligibleError';
  }
}

/** Rows that die with the account: the user's own persona-scoped rows PLUS
 *  every row scoped to an unused personality being deleted with the account. */
function blastRadiusFilter(
  personaIds: string[],
  deletedPersonalityIds: string[]
): { OR: [{ personaId: { in: string[] } }, { personalityId: { in: string[] } }] } {
  return {
    OR: [{ personaId: { in: personaIds } }, { personalityId: { in: deletedPersonalityIds } }],
  };
}

/**
 * Delete the rows the FK graph can't reach: the three no-FK tables that would
 * otherwise silently orphan. Runs BEFORE the cascade, inside the same
 * transaction, so a mid-flight failure leaves the account fully intact.
 */
async function sweepLooseRefs(
  tx: Prisma.TransactionClient,
  args: {
    userId: string;
    normalizedNames: readonly string[];
    talkedPersonalityIds: readonly string[];
    scope: ReturnType<typeof blastRadiusFilter>;
    discordUserId: string;
  }
): Promise<{
  factsSweptByTag: number;
  pendingMemories: number;
  diagnosticLogs: number;
  commandEvents: number;
}> {
  const { userId, normalizedNames, talkedPersonalityIds, scope, discordUserId } = args;

  const factsSweptByTag = await sweepFactsByEntityTags(tx, {
    userId,
    normalizedNames,
    talkedPersonalityIds,
  });

  // NULL-persona memories: nothing writes them today (pools are a future phase
  // that must define its own erasure semantics before shipping); no sweep here.

  // pending_memories has loose refs with no user FK — both arms, so no
  // orphaned rows survive against the user's personas OR dead characters.
  // eslint-disable-next-line @tzurot/no-direct-memory-retire -- account erasure removes the user's rows wholesale; the pending rows go with the rest of the account, not as a retirement
  const pendingMemories = await tx.pendingMemory.deleteMany({ where: scope });

  // Diagnostic logs key on the loose Discord-ID string, not the user FK.
  const diagnosticLogs = await tx.llmDiagnosticLog.deleteMany({
    where: { userId: discordUserId },
  });

  // Command telemetry keys on the loose Discord-ID string, not the user FK.
  const commandEvents = await tx.commandEvent.deleteMany({
    where: { userId: discordUserId },
  });

  return {
    factsSweptByTag,
    pendingMemories: pendingMemories.count,
    diagnosticLogs: diagnosticLogs.count,
    commandEvents: commandEvents.count,
  };
}

/**
 * Clear channel activations the departing user created on re-homed characters
 * so their channels stop auto-responding after they lose access. Runs inside
 * the deletion transaction BEFORE `tx.user.delete` nulls `createdBy` via
 * `ON DELETE SET NULL`. Activations created by other users remain intact.
 */
async function clearDepartingUserActivations(
  tx: Prisma.TransactionClient,
  userId: string,
  reHomedIds: string[]
): Promise<string[]> {
  if (reHomedIds.length === 0) {
    return [];
  }
  // Intentionally unbounded (exception to the bounded-findMany rule): every
  // activation created by the departing user on a re-homed character must be
  // cleared so no channel stays bound to a character they can no longer access.
  const activations = await tx.channelSettings.findMany({
    where: { activatedPersonalityId: { in: reHomedIds }, createdBy: userId },
    select: { channelId: true },
  });
  if (activations.length > 0) {
    await tx.channelSettings.updateMany({
      where: { activatedPersonalityId: { in: reHomedIds }, createdBy: userId },
      data: { activatedPersonalityId: null },
    });
  }
  return activations.map(row => row.channelId);
}

export class AccountDeletionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly editHooks?: ConversationSyncEditHooks
  ) {}

  async preview(userId: string): Promise<AccountDeletePreview> {
    // Intentionally unbounded (exception to the bounded-findMany rule): the
    // deletion scope must cover the COMPLETE owned set — a paginated page
    // here would silently leave orphans outside the sweep filters.
    const personas = await this.prisma.persona.findMany({
      where: { ownerId: userId },
      select: { id: true },
    });
    const ownedCharacters = await this.prisma.personality.findMany({
      where: { ownerId: userId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    const personaIds = personas.map(persona => persona.id);
    const ownedIds = ownedCharacters.map(character => character.id);
    // Compute cross-user reach first so preview counts reflect only what will
    // actually be deleted (shared characters are re-homed, not deleted).
    const reach = await countCrossUserReach(this.prisma, userId, ownedIds);
    const unusedOwnedIds = ownedIds.filter(id => !reach.has(id));
    const scope = blastRadiusFilter(personaIds, unusedOwnedIds);

    const [conversationMessages, memories, facts, activeExport] = await Promise.all([
      this.prisma.conversationHistory.count({ where: scope }),
      this.prisma.memory.count({ where: scope }),
      this.prisma.memoryFact.count({ where: scope }),
      this.prisma.exportJob.findFirst({
        where: { userId, status: { in: ['pending', 'in_progress'] } },
        select: { id: true },
      }),
    ]);

    return {
      confirmationPhrase: ACCOUNT_DELETE_CONFIRMATION_PHRASE,
      ownedCharacters: ownedCharacters.map(character => ({
        id: character.id,
        name: character.name,
        otherUsersWithData: reach.get(character.id) ?? 0,
      })),
      counts: {
        personas: personaIds.length,
        characters: unusedOwnedIds.length,
        conversationMessages,
        memories,
        facts,
      },
      hasActiveExport: activeExport !== null,
    };
  }

  async deleteAccount(
    userId: string,
    discordUserId: string,
    mode: AccountDeletionMode,
    runContext: string | null = null
  ): Promise<AccountDeletionSummary> {
    // Both retention and self-serve re-home cross-user characters to the
    // sentinel instead of cascading them; ensure that holder row exists BEFORE
    // the deletion tx (its circular-FK CTE must not nest inside the
    // constraints-deferred tx).
    const sentinelId = await ensureOrphanSentinel(this.prisma);

    const { summary, strippedQuotes } = await this.prisma.$transaction(
      tx =>
        executeAccountDeletionTx(tx, {
          userId,
          discordUserId,
          mode,
          runContext,
          sentinelId,
        }),
      { timeout: DELETION_TX_TIMEOUT_MS }
    );

    const quoteCut = await cutAuthorQuotesAfterCommit(this.prisma, strippedQuotes, this.editHooks);

    logger.warn(
      {
        discordUserId,
        mode,
        personas: summary.personas,
        characters: summary.characters,
        conversationMessages: summary.conversationMessages,
        memories: summary.memories,
        facts: summary.facts,
        factsSweptByTag: summary.factsSweptByTag,
        pendingMemories: summary.pendingMemories,
        diagnosticLogs: summary.diagnosticLogs,
        commandEvents: summary.commandEvents,
        quotesRemoved: strippedQuotes.quotesRemoved,
        forwardedOriginsCleared: strippedQuotes.forwardedOriginsCleared,
        ...(quoteCut !== null && {
          quoteMemoriesCut: quoteCut.memoriesCut,
          quotePendingsCut: quoteCut.pendingsCut,
          quoteLockedSkipped: quoteCut.lockedSkipped,
          quoteChunkedSkipped: quoteCut.chunkedSkipped,
        }),
      },
      'ACCOUNT DELETED'
    );

    return summary;
  }
}

interface AccountDeletionTxResult {
  readonly summary: AccountDeletionSummary;
  readonly strippedQuotes: StrippedAuthorQuotes;
}

async function finalizeDeletionSummary(
  tx: Prisma.TransactionClient,
  params: {
    mode: AccountDeletionMode;
    discordUserId: string;
    runContext: string | null;
    personaCount: number;
    conversationMessages: number;
    memories: number;
    facts: number;
    swept: {
      factsSweptByTag: number;
      pendingMemories: number;
      diagnosticLogs: number;
      commandEvents: number;
    };
    deletedCharacters: { id: string; name: string; slug: string }[];
    reHomedCharacters: { id: string; name: string }[];
    charactersReHomed: number;
    clearedChannelIds: string[];
    feedbackMessageIds: string[];
  }
): Promise<AccountDeletionSummary> {
  const { deletedCharacters, reHomedCharacters } = params;
  const deletedIds = deletedCharacters.map(character => character.id);
  const characterSlugs = deletedCharacters.map(character => character.slug);
  const counts = {
    personas: params.personaCount,
    characters: deletedIds.length,
    conversationMessages: params.conversationMessages,
    memories: params.memories,
    facts: params.facts,
    ...params.swept,
    charactersReHomed: params.charactersReHomed,
  };

  // Audit row inside the transaction (D14): written after the cascade so
  // it records real counts, and INSIDE so a process death between commit
  // and log-write cannot produce a purged account with no ledger entry.
  // `retention_purge_log` has no FK to users, so it survives the cascade.
  const auditLogId =
    params.mode === 'retention'
      ? await recordPurgeSuccess(tx, {
          targetDiscordId: params.discordUserId,
          runContext: params.runContext,
          deletionCounts: counts,
          offDbPending: { characterSlugs, feedbackMessageIds: params.feedbackMessageIds },
        })
      : null;

  return {
    ...counts,
    characterNames: deletedCharacters.map(character => character.name),
    keptCharacterNames: reHomedCharacters.map(character => character.name),
    characterSlugs,
    characterIds: deletedIds,
    reHomedCharacterIds: reHomedCharacters.map(character => character.id),
    clearedChannelIds: params.clearedChannelIds,
    feedbackMessageIds: params.feedbackMessageIds,
    auditLogId,
  };
}

async function executeAccountDeletionTx(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    discordUserId: string;
    mode: AccountDeletionMode;
    runContext: string | null;
    sentinelId: string;
  }
): Promise<AccountDeletionTxResult> {
  const { userId, discordUserId, mode, runContext, sentinelId } = params;
  await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;

  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { username: true, isSuperuser: true },
  });
  if (user.isSuperuser) {
    throw new SuperuserDeletionError();
  }

  // TOCTOU close (D4): the cohort was selected earlier, so re-evaluate
  // eligibility HERE, inside the transaction — a user who became active
  // in between has cleared their unreachable flag or bumped
  // last_active_at, and erasing them would delete a live account. The
  // throw is what rolls this transaction back.
  if (mode === 'retention' && !(await isStillEligibleForPurge(tx, userId))) {
    throw new RetentionIneligibleError();
  }

  // Intentionally unbounded (exception to the bounded-findMany rule):
  // the cascade scope, tag vocabulary, and pending-memories arms all
  // require the COMPLETE owned set — a partial page would orphan rows.
  const personas = await tx.persona.findMany({
    where: { ownerId: userId },
    select: { id: true, name: true, preferredName: true },
  });
  const ownedCharacters = await tx.personality.findMany({
    where: { ownerId: userId },
    select: { id: true, name: true, slug: true },
  });
  const personaIds = personas.map(persona => persona.id);

  // Characters other users have data with are re-homed to the sentinel
  // (surviving the cascade) rather than deleted in BOTH modes:
  // - retention: keeps originalOwnerDiscordId for reclamation, stays open
  // - self-serve: clears originalOwnerDiscordId, closes to new users
  // Only the rest ('deletedCharacters') die with the account, and only
  // THEIR personality-scoped rows enter the sweep scope — a re-homed
  // survivor's other-user data is never touched.
  const { deletedCharacters, reHomedCharacters, charactersReHomed } =
    await reHomeCrossUserCharacters(tx, {
      userId,
      originalOwnerDiscordId: mode === 'retention' ? discordUserId : null,
      closedToNewUsers: mode === 'self-serve',
      sentinelId,
      ownedCharacters,
    });
  const deletedIds = deletedCharacters.map(character => character.id);
  const reHomedIds = reHomedCharacters.map(character => character.id);
  const clearedChannelIds =
    mode === 'self-serve' ? await clearDepartingUserActivations(tx, userId, reHomedIds) : [];
  const scope = blastRadiusFilter(personaIds, deletedIds);

  const [conversationMessages, memories, facts] = await Promise.all([
    tx.conversationHistory.count({ where: scope }),
    tx.memory.count({ where: scope }),
    tx.memoryFact.count({ where: scope }),
  ]);

  const normalizedNames = buildNormalizedAccountNames(user.username, personas);
  const talkedPersonalityIds = await findTalkedPersonalityIds(tx, personaIds, deletedIds);

  const swept = await sweepLooseRefs(tx, {
    userId,
    normalizedNames,
    talkedPersonalityIds,
    scope,
    discordUserId,
  });

  // Intentionally unbounded (exception to the bounded-findMany rule): every
  // posted owner-channel feedback copy for the departing user must be deleted.
  const feedbackRows = await tx.userFeedback.findMany({
    where: { userId, ownerChannelMessageId: { not: null } },
    select: { ownerChannelMessageId: true },
  });
  const feedbackMessageIds = feedbackRows
    .map(row => row.ownerChannelMessageId)
    .filter((id): id is string => id !== null);

  // Everything else is one cascade.
  await tx.user.delete({ where: { id: userId } });

  // Departing user's own history rows cascaded above, so only surviving
  // other-user rows remain to scan for stored quotes and forwarded origins.
  const strippedQuotes = await stripAuthorQuotesInTx(tx, discordUserId);

  await recordErasedEntitySuppression(tx, { normalizedNames, talkedPersonalityIds });

  const summary = await finalizeDeletionSummary(tx, {
    mode,
    discordUserId,
    runContext,
    personaCount: personaIds.length,
    conversationMessages,
    memories,
    facts,
    swept,
    deletedCharacters,
    reHomedCharacters,
    charactersReHomed,
    clearedChannelIds,
    feedbackMessageIds,
  });

  return { summary, strippedQuotes };
}
