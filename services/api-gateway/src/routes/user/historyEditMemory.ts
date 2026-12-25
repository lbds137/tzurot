/**
 * Keeps the long-term memory of one exchange in step with an edited assistant
 * reply.
 *
 * A triggered memory keys on the TRIGGER (user) message id, not the reply's,
 * and stores `{user}: <message>\n{assistant}: <reply>`. So the memory for a
 * triggered edited reply is found in two hops: the user row that triggered the
 * reply, then the memory whose `messageIds` contain that row's Discord id. A
 * not-yet-stored exchange lives in a `PendingMemory` row with the same text
 * template and the same trigger id in `metadata.messageIds`; the pending retry
 * stores its text verbatim, so that row must follow the edit too.
 *
 * An untriggered reply (such as a personal weigh-in / chime-in) stores a
 * memory with empty `messageIds` and a pending row with empty
 * `metadata.messageIds`. On Edit, when no immediate trigger row exists and the
 * reply is non-blank, planning delegates to `planUntriggeredExchange` across
 * `[row.createdAt, now]`; when a preceding user row exists with no linked
 * memory or pending rows, Edit falls back to `planUntriggeredExchange` bounded
 * to `[row.createdAt, row.createdAt + REPLY_PAIRING_WINDOW_MS]` (Reroll
 * disables that fallback via `allowUntriggeredFallback: false`).
 *
 * Two steps: `planExchangeMemorySync` decides (read-only), and
 * `applyExchangeMemorySync` writes what the plan names. A blocked plan means the
 * edit must not happen, because memory would disagree with the history.
 */

import {
  findImmediateTriggerRow,
  findSiblingCandidates,
  pendingMessageIds,
  storedReply,
} from '@tzurot/conversation-history';
import { REPLY_PAIRING_WINDOW_MS } from '@tzurot/common-types/constants/message';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { rewriteReplyInExchangeText } from '@tzurot/common-types/utils/memoryReplyRewrite';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { writeMemoryContent } from './memorySingle.js';
import { findPrimaryRows } from './historyEditMemoryPrimary.js';
import {
  loadSiblingRows,
  memoryBlocker,
  type EditedReplyRow,
  type ExchangeMemoryPlan,
  type MemoryPlanClient,
  type MemorySyncBlockReason,
  type PlanExclusions,
  type PrimaryCoverage,
  type SiblingBlocker,
} from './historyEditMemorySiblings.js';
import {
  planUntriggeredExchange,
  primaryBlockReason,
  REPLY_OFF_TEMPLATE,
  templateBlock,
} from './historyEditMemoryUntriggered.js';

export type { EditedReplyRow, ExchangeMemoryPlan, MemorySyncBlockReason };

const logger = createLogger('user-history-edit-memory');

/** What a plan leaves out of its queries, whether it takes stale orphans along, and fallback/log controls. */
export interface ExchangePlanOptions extends PlanExclusions {
  includeStaleOrphans?: boolean;
  /** Whether a triggered reply with no linked memory falls back to bounded untriggered lookup (default `true`). */
  allowUntriggeredFallback?: boolean;
  /** Caller label for block warning logs (default `'edit'`). */
  caller?: 'edit' | 'reroll';
}

interface SiblingPlan {
  blocked: MemorySyncBlockReason | null;
  memoryIds: string[];
  pendingIds: string[];
}

function primaryCoverage(
  triggerIds: string[],
  memory: { id: string } | undefined,
  pending: { id: string } | undefined
): PrimaryCoverage {
  return { triggerIds, memoryId: memory?.id, pendingId: pending?.id };
}

/** A sibling row that holds the pre-edit reply, with what stops it being rewritten. */
interface SiblingMatch {
  id: string;
  text: string;
  blocker: SiblingBlocker;
}

/**
 * Plan the other memories of this reply (coalesced replies: other users', and
 * the editor's own earlier messages). A memory
 * or pending row is a sibling only when it belongs to a candidate's persona and
 * trigger AND holds exactly the pre-edit reply; one with a different reply is
 * another exchange and is ignored. One batched query per table, never one per
 * candidate.
 */
async function planSiblings(
  prisma: MemoryPlanClient,
  row: EditedReplyRow,
  newReply: string | undefined,
  primary: PrimaryCoverage,
  exclusions: PlanExclusions
): Promise<SiblingPlan> {
  const none: SiblingPlan = { blocked: null, memoryIds: [], pendingIds: [] };
  const candidates = await findSiblingCandidates(prisma, row, primary.triggerIds);
  if (candidates.length === 0) {
    return none;
  }
  const { memories, pendings } = await loadSiblingRows(
    prisma,
    row.personalityId,
    candidates,
    primary,
    { ...exclusions, replyText: row.content }
  );

  const reasons = new Set<MemorySyncBlockReason>();
  const memoryIds = new Set<string>();
  const pendingIds = new Set<string>();
  const collect = (matches: SiblingMatch[], ids: Set<string>): void => {
    if (matches.length > 1) {
      reasons.add('ambiguous');
    }
    for (const match of matches) {
      ids.add(match.id);
      for (const reason of [match.blocker, templateBlock(match.text, newReply)]) {
        if (reason !== null) {
          reasons.add(reason);
        }
      }
    }
  };
  for (const candidate of candidates) {
    const owns = (personaId: string | null, ids: string[]): boolean =>
      personaId === candidate.personaId && ids.some(id => candidate.discordMessageId.includes(id));
    // Invariant: the history row's `content` equals the reply half of the memory
    // text, both written from the ai-worker's response content; the component
    // test "rewrites the other user memory and pending row" pins it. A row that
    // is the candidate's but holds a different reply is another exchange.
    const sameReply = (id: string, text: string): boolean => {
      const same = storedReply(text) === row.content;
      if (!same) {
        logger.debug(
          { rowId: row.id, candidatePersonaId: candidate.personaId, candidateRowId: id },
          'Sibling memory row holds a different reply; left alone'
        );
      }
      return same;
    };
    collect(
      memories
        .filter(
          memory =>
            owns(memory.personaId, memory.messageIds) && sameReply(memory.id, memory.content)
        )
        .map(memory => ({
          id: memory.id,
          text: memory.content,
          blocker: memoryBlocker(memory, row.personaId),
        })),
      memoryIds
    );
    collect(
      pendings
        .filter(
          pending =>
            owns(pending.personaId, pendingMessageIds(pending.metadata)) &&
            sameReply(pending.id, pending.text)
        )
        .map(pending => ({ id: pending.id, text: pending.text, blocker: null })),
      pendingIds
    );
  }

  // Same order as the primary: ambiguity, locks, chunking, then the reply itself.
  // (A matched sibling already parses as stored, so no stored `off-template`.)
  const order: MemorySyncBlockReason[] = [
    'ambiguous',
    'locked',
    'other-locked',
    'chunked',
    REPLY_OFF_TEMPLATE,
  ];
  return {
    blocked: order.find(reason => reasons.has(reason)) ?? null,
    memoryIds: [...memoryIds],
    pendingIds: [...pendingIds],
  };
}

function combineIds(
  ownId: string | undefined,
  siblingIds: string[],
  orphanIds: string[],
  includeOrphans: boolean
): string[] {
  return [
    ...(ownId === undefined ? [] : [ownId]),
    ...siblingIds,
    ...(includeOrphans ? orphanIds : []),
  ];
}

/**
 * Decide how the exchange's memory follows an edit of `row`. Read-only.
 *
 * When `trigger === null`: blank content (`row.content.trim() === ''`) returns
 * `{ kind: 'none' }` on Edit so slow (>60s) or post-assistant blank replies
 * remain editable (Reroll calls `planUntriggeredExchange` directly when
 * `trigger === null` and keeps `{ kind: 'blocked', reason: 'ambiguous' }` for
 * blank replies); non-blank content delegates to `planUntriggeredExchange` over
 * the open-ended `[row.createdAt, now]` window.
 *
 * When `trigger !== null` and no primary, sibling, or orphan memory matches: if
 * `allowUntriggeredFallback !== false` and `row.content.trim() !== ''`, falls
 * back to `planUntriggeredExchange` with
 * `maxCreatedAt: new Date(row.createdAt.getTime() + REPLY_PAIRING_WINDOW_MS)`
 * so a weigh-in right after an unanswered user row is synced while a later,
 * unrelated weigh-in with the same text is left untouched (pinned by
 * `historyEdit.component.test.ts`). Reroll passes
 * `allowUntriggeredFallback: false` and skips untriggered fallback queries on
 * triggered replies.
 *
 * @param newReply when given, an edit that would make a stored text
 * unparseable is `off-template`; without it only the stored shape is checked.
 * @param options row ids to leave out of every query (primary, pending and
 * sibling): a reroll's freshly written memories, which carry the same trigger
 * id as the rows being replaced and must be neither planned nor counted as
 * ambiguity. `includeStaleOrphans` adds the unlocked, unchunked rows under the
 * same trigger that hold another reply and are older than the job lifetime
 * (a reroll's abandoned attempts) to a `sync` plan; Edit Response leaves them
 * alone, a reroll removes them. `allowUntriggeredFallback` (default `true`)
 * gates the bounded triggered-to-untriggered fallback; `caller` (default
 * `'edit'`) labels block warning logs.
 */
export async function planExchangeMemorySync(
  prisma: MemoryPlanClient,
  row: EditedReplyRow,
  newReply?: string,
  options: ExchangePlanOptions = {}
): Promise<ExchangeMemoryPlan> {
  const caller = options.caller ?? 'edit';
  const { channelId, personalityId, personaId } = row;
  // personaId is scoped too: a shared channel can hold another persona's turn
  // just before this reply, and its memory is not this one.
  const trigger = await findImmediateTriggerRow(prisma, {
    channelId,
    personalityId,
    personaId,
    createdAt: row.createdAt,
  });

  if (trigger === null) {
    if (row.content.trim() === '') {
      return { kind: 'none' };
    }
    return planUntriggeredExchange(prisma, row, newReply, {
      excludeMemoryIds: options.excludeMemoryIds,
      excludePendingIds: options.excludePendingIds,
      caller,
    });
  }

  const { memories, pendings, orphanMemoryIds, orphanPendingIds, blocked } = await findPrimaryRows(
    prisma,
    row,
    trigger.discordMessageId,
    options
  );
  const orphans = options.includeStaleOrphans === true;

  if (blocked !== null) {
    logger.warn(
      { rowId: row.id, reason: blocked },
      `Exchange memory rows under the trigger cannot be told apart; ${caller} blocked`
    );
    return { kind: 'blocked', reason: blocked };
  }

  if (memories.length > 1 || pendings.length > 1) {
    logger.warn(
      { rowId: row.id, memoryMatches: memories.length, pendingMatches: pendings.length },
      `Ambiguous exchange memory match; ${caller} blocked`
    );
    return { kind: 'blocked', reason: 'ambiguous' };
  }
  const memory = memories.at(0);
  const pending = pendings.at(0);

  const reason = primaryBlockReason(memory, pending, newReply);
  if (reason !== null) {
    if (reason !== 'locked' && reason !== 'chunked') {
      logger.warn(
        { rowId: row.id, memoryId: memory?.id, pendingId: pending?.id, reason },
        `Exchange memory cannot follow the ${caller}; ${caller} blocked`
      );
    }
    return { kind: 'blocked', reason };
  }

  // The primary's reasons outrank the siblings': a block here is another
  // memory of the same coalesced reply (another user's, or the editor's own
  // earlier message).
  const siblings = await planSiblings(
    prisma,
    row,
    newReply,
    primaryCoverage(trigger.discordMessageId, memory, pending),
    options
  );
  if (siblings.blocked !== null) {
    logger.warn(
      { rowId: row.id, reason: siblings.blocked },
      `A sibling exchange memory cannot follow the ${caller}; ${caller} blocked`
    );
    return { kind: 'blocked', reason: siblings.blocked };
  }

  const memoryIds = combineIds(memory?.id, siblings.memoryIds, orphanMemoryIds, orphans);
  const pendingIds = combineIds(pending?.id, siblings.pendingIds, orphanPendingIds, orphans);
  if (memoryIds.length > 0 || pendingIds.length > 0) {
    return { kind: 'sync', memoryIds, pendingIds };
  }
  if (options.allowUntriggeredFallback === false || row.content.trim() === '') {
    return { kind: 'none' };
  }
  return planUntriggeredExchange(prisma, row, newReply, {
    excludeMemoryIds: options.excludeMemoryIds,
    excludePendingIds: options.excludePendingIds,
    caller,
    maxCreatedAt: new Date(row.createdAt.getTime() + REPLY_PAIRING_WINDOW_MS),
  });
}

/**
 * Write what a `sync` plan names. Each row is re-read by id so the rewrite
 * applies to its current text; a row that vanished or stopped matching the
 * template since planning is skipped with a warning.
 *
 * @returns whether every planned row was written; a skipped row is `false`.
 */
export async function applyExchangeMemorySync(
  prisma: PrismaClient,
  plan: Extract<ExchangeMemoryPlan, { kind: 'sync' }>,
  newReply: string
): Promise<boolean> {
  let allWritten = true;
  for (const memoryId of plan.memoryIds) {
    allWritten = (await applyMemory(prisma, memoryId, newReply)) && allWritten;
  }
  for (const pendingId of plan.pendingIds) {
    allWritten = (await applyPending(prisma, pendingId, newReply)) && allWritten;
  }
  return allWritten;
}

/** Rewrite one memory's reply; false when it vanished or stopped parsing. */
async function applyMemory(
  prisma: PrismaClient,
  memoryId: string,
  newReply: string
): Promise<boolean> {
  const memory = await prisma.memory.findUnique({
    where: { id: memoryId },
    select: { content: true },
  });
  const rewritten = memory === null ? null : rewriteReplyInExchangeText(memory.content, newReply);
  if (rewritten === null) {
    logger.warn({ memoryId }, 'Planned memory no longer rewritable; skipped');
    return false;
  }
  await writeMemoryContent(prisma, memoryId, rewritten);
  return true;
}

/** Rewrite one pending row's reply; false when it vanished or stopped parsing. */
async function applyPending(
  prisma: PrismaClient,
  pendingId: string,
  newReply: string
): Promise<boolean> {
  const pending = await prisma.pendingMemory.findUnique({
    where: { id: pendingId },
    select: { text: true },
  });
  const rewritten = pending === null ? null : rewriteReplyInExchangeText(pending.text, newReply);
  if (rewritten !== null) {
    // updateMany: the row can be consumed between the read above and this write,
    // and a vanished row must be a warned skip, not a thrown not-found.
    const { count } = await prisma.pendingMemory.updateMany({
      where: { id: pendingId },
      data: { text: rewritten },
    });
    if (count > 0) {
      return true;
    }
  }
  logger.warn({ pendingId }, 'Planned pending memory gone or unrewritable');
  return false;
}
