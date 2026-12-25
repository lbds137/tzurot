/**
 * Memory-deletion propagation (memory-architecture Phase 0, R8: deletion means
 * deletion).
 *
 * Memories carry the triggering Discord message id in `messageIds`. When the
 * user deletes the turn that produced a memory, the memory is soft-deleted
 * (`visibility='deleted'` — the same state the RAG retrieval filter excludes),
 * so a deletion the user asked for isn't silently undone by retrieval pulling
 * the derived memory back into the next prompt.
 *
 * Serves BOTH deletion paths. A purge calls `forgetUntriggeredMemories` (the
 * memories with no trigger message), then `propagateDeletionToFacts`, then per
 * batch `deletePendingMemoriesForMessages` and `propagateDeletionToMemories`; a
 * sync-found deletion runs its own transaction (`forgetDeletedMessages.ts`,
 * which also forgets a deleted reply's memory) and calls the fact cascade and
 * the pinned-memory warning from here.
 * A purge must propagate itself: it hard-deletes the very rows a later sync
 * would resolve message ids from.
 *
 * The chain continues one layer down: extracted facts carry their source
 * memory ids in `source_memory_ids`, so a memory deletion also retires the
 * facts distilled from it (`propagateDeletionToFacts`) — otherwise fact
 * retrieval keeps serving a statement whose only evidence the user erased.
 *
 * **Not called by time-based retention.** `cleanupOldHistory` ages conversation
 * rows out on a schedule; long-term memory is meant to OUTLIVE that window, and
 * propagating there would quietly delete every memory whose source turn got old.
 * The trigger is a user asking for deletion, never the clock. The one clock-driven
 * caller of the fact step is the erase of forgotten memories
 * (`forgottenMemoryErase.ts`), which runs it for rows the user already forgot.
 */

import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { keepPinnedGroups, pinnedChunkGroups } from './pinnedChunkGroups.js';
import {
  deletePendingsOfMessages,
  pendingsLeft,
  retireMemories,
  type PendingsSettled,
} from './retireMemories.js';

const logger = createLogger('memory-deletion-propagation');

/** The client the fact cascade runs on: the app client or a transaction. */
export type FactCascadeDb = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;

/**
 * Narrows a deletion to the purged character, and to one persona when
 * `personaId` is non-empty. One message can address several characters.
 * Pinned by memoryDeletionPropagation.test.ts.
 */
interface DeletionScope {
  personalityId: string;
  personaId?: string;
}

/** The memory filter of a scope; no scope filters nothing. */
function scopeWhere(scope?: DeletionScope): { personalityId?: string; personaId?: string } {
  if (scope === undefined) {
    return {};
  }
  const { personalityId, personaId } = scope;
  return {
    personalityId,
    ...(personaId !== undefined && personaId.length > 0 && { personaId }),
  };
}

/**
 * Soft-delete the memories derived from the given Discord messages, within
 * `scope` when one is given.
 *
 * Locked memories are deliberately PRESERVED: a user pin is explicit curation
 * that outranks source deletion — the skip is logged so the tension stays
 * observable rather than silent. A pin on any chunk keeps its whole group
 * (ConversationRetentionService.component.test.ts).
 *
 * Non-fatal by design: a propagation failure must never break the deletion path
 * that called it. The rows the user asked to delete are already gone; failing
 * the whole operation because the derived-memory cleanup stumbled would be a
 * worse outcome than a logged miss.
 *
 * `settled` is the pending step's proof, from `deletePendingMemoriesForMessages`.
 * The memory step runs even when that step failed: skipping it would keep the
 * memories the user asked to delete (memoryDeletionPropagation.test.ts).
 */
export async function propagateDeletionToMemories(
  prisma: PrismaClient,
  settled: PendingsSettled,
  discordMessageIds: string[],
  scope?: DeletionScope
): Promise<void> {
  const ids = discordMessageIds.filter(id => id.length > 0);
  if (ids.length === 0) {
    return;
  }
  try {
    const pinned = await pinnedChunkGroups(prisma, [], ids);
    const count = await retireMemories(prisma, settled, {
      messageIds: { hasSome: ids },
      visibility: 'normal',
      ...scopeWhere(scope),
      ...(pinned.length > 0 && { AND: [keepPinnedGroups(pinned)] }),
    });
    if (count > 0) {
      logger.info(
        { memoriesDeleted: count, sourceMessages: ids.length },
        'Propagated message deletion to linked memories'
      );
      await propagateDeletionToFacts(prisma);
    }
    await warnLockedRetained(prisma, ids, scope);
  } catch (error) {
    logger.error({ err: error }, 'Memory deletion propagation failed (non-fatal)');
  }
}

/**
 * Log the pinned memories that survive the deletion of these messages, within
 * `scope` when one is given (memoryDeletionPropagation.test.ts). Throws on a DB
 * error.
 */
export async function warnLockedRetained(
  prisma: PrismaClient,
  ids: string[],
  scope?: DeletionScope
): Promise<void> {
  const lockedRetained = await prisma.memory.count({
    where: {
      messageIds: { hasSome: ids },
      visibility: 'normal',
      isLocked: true,
      ...scopeWhere(scope),
    },
  });
  if (lockedRetained > 0) {
    logger.warn(
      { lockedRetained, sourceMessages: ids.length },
      'Locked memories retained despite source-message deletion (pin outranks propagation)'
    );
  }
}

/**
 * Delete the not-yet-stored (pending) memories of the given Discord messages, so
 * a retry cannot store a memory for a turn the user purged. For the purge path
 * only: a sync-found deletion deletes just the deleted reply's pending rows.
 *
 * Call it BEFORE `propagateDeletionToMemories`. The guarded insert in
 * ai-worker's `PgvectorMemoryAdapter` checks the pending row, so a store that
 * committed ahead of this delete is then visible to the memory update.
 *
 * One message can address several characters, so `scope` narrows the delete to
 * the purged character, and to one persona when `personaId` is non-empty.
 * Without a scope every waiting row of the messages goes.
 *
 * Non-fatal, like the memory propagation above. The returned proof is settled on
 * every path, a failed delete included: the caller passes it on either way, and
 * the memory step still runs (`propagateDeletionToMemories`).
 */
export async function deletePendingMemoriesForMessages(
  prisma: PrismaClient,
  discordMessageIds: string[],
  scope?: DeletionScope
): Promise<PendingsSettled> {
  const ids = discordMessageIds.filter(id => id.length > 0);
  if (ids.length === 0) {
    return pendingsLeft('no message ids');
  }
  const personalityId = scope?.personalityId ?? null;
  const personaId =
    scope?.personaId !== undefined && scope.personaId.length > 0 ? scope.personaId : null;
  try {
    const settled = await deletePendingsOfMessages(prisma, {
      messageIds: ids,
      personalityId,
      personaId,
    });
    if (settled.count > 0) {
      logger.info(
        { pendingDeleted: settled.count, sourceMessages: ids.length },
        'Deleted pending memories of purged messages'
      );
    }
    return settled;
  } catch (error) {
    logger.error({ err: error }, 'Pending memory deletion failed (non-fatal)');
    return pendingsLeft('the pending delete failed; see the error log');
  }
}

/**
 * Retire the facts whose source memories have been deleted (R8, fact layer).
 *
 * ANY-source semantics (owner call): a fact is retired the moment any of its
 * `source_memory_ids` points at a deleted memory — the statement's evidence is
 * gone from the layer the user acted on, and content corroborated by surviving
 * memories is still reachable through memory retrieval itself. Extraction
 * REPLACES a fact's sources on re-observation, so a fact revived by fresh
 * evidence carries only living sources and is not re-retired by this sweep.
 *
 * User curation outranks the cascade: locked facts and corrected-tier facts
 * are retained — the same carve-outs every extraction write already honors.
 * `forgotten` and superseded rows are already out of retrieval and keep their
 * own states.
 *
 * The predicate matches against ALL deleted memories rather than a list of
 * just-deleted ids: every invocation also heals any fact a pre-cascade
 * deletion left behind, and no caller has to plumb id lists through
 * `updateMany` calls that don't return them. It is written as an array overlap
 * because that can use the GIN index on `source_memory_ids`, which a
 * `= ANY` join could not.
 *
 * Throws on a DB error. `propagateDeletionToFacts` is the non-fatal wrapper; the
 * forgotten-memory erase runs this one inside its batch transaction, so a failed
 * cascade rolls the batch back and nothing in it is erased.
 */
export async function retireFactsOfDeletedMemories(db: FactCascadeDb): Promise<void> {
  const retired = await db.$executeRaw`
    UPDATE memory_facts
    SET visibility = 'deleted', updated_at = NOW()
    WHERE memory_facts.visibility = 'normal'
      AND memory_facts.forgotten = false
      AND memory_facts.superseded_at IS NULL
      AND memory_facts.is_locked = false
      AND memory_facts.tier <> 'corrected'
      AND memory_facts.source_memory_ids && (SELECT COALESCE(array_agg(id::text), '{}') FROM memories WHERE visibility = 'deleted')
  `;
  if (retired > 0) {
    // Counted only when the cascade actually fired: curation-retained rows
    // persist across invocations, and re-warning about the same rows on
    // every no-op sweep would bury the lines that matter.
    const curationRetained = await db.$queryRaw<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM memory_facts
      WHERE visibility = 'normal'
        AND forgotten = false
        AND superseded_at IS NULL
        AND (is_locked = true OR tier = 'corrected')
        AND memory_facts.source_memory_ids && (SELECT COALESCE(array_agg(id::text), '{}') FROM memories WHERE visibility = 'deleted')
    `;
    logger.info(
      { factsRetired: retired, curationRetained: curationRetained[0]?.count ?? 0 },
      'Propagated memory deletion to derived facts'
    );
  }
}

/**
 * The non-fatal wrapper of `retireFactsOfDeletedMemories`, with the same
 * contract as the memory propagation above: a cascade failure must never break
 * the deletion that triggered it.
 */
export async function propagateDeletionToFacts(prisma: PrismaClient): Promise<void> {
  try {
    await retireFactsOfDeletedMemories(prisma);
  } catch (error) {
    logger.error({ err: error }, 'Fact deletion propagation failed (non-fatal)');
  }
}
