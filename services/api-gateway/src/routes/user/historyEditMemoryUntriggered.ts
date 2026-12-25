/**
 * Shared template/block checks and untriggered exchange memory planning.
 *
 * A reply with no trigger message (such as a personal weigh-in / chime-in)
 * stores its memory with empty `messageIds` and its pending row with empty
 * `metadata.messageIds`. Both Edit Response and Reroll match those rows by the
 * exact pre-edit reply text inside the untriggered candidate window.
 */

import {
  findUntriggeredMemoryCandidates,
  pendingMessageIds,
  storedReply,
} from '@tzurot/conversation-history';
import { rewriteReplyInExchangeText } from '@tzurot/common-types/utils/memoryReplyRewrite';
import { splitMemoryContent } from '@tzurot/common-types/utils/memoryContentSplit';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  type EditedReplyRow,
  type ExchangeMemoryPlan,
  type MemoryPlanClient,
  type PlanExclusions,
} from './historyEditMemorySiblings.js';

const logger = createLogger('user-history-edit-memory-untriggered');

/** The block reason for a new reply that would make a stored text unparseable. */
export const REPLY_OFF_TEMPLATE = 'reply-off-template' as const;

type PrimaryBlock = Extract<ExchangeMemoryPlan, { kind: 'blocked' }>['reason'];

/**
 * Why `text` cannot follow an edit, or null when it can (to `newReply` when
 * given, else as stored).
 */
export function templateBlock(
  text: string,
  newReply: string | undefined
): 'off-template' | 'reply-off-template' | null {
  if (splitMemoryContent(text) === null) {
    return 'off-template';
  }
  if (newReply !== undefined && rewriteReplyInExchangeText(text, newReply) === null) {
    return REPLY_OFF_TEMPLATE;
  }
  return null;
}

/**
 * Why the primary rows cannot follow the edit, or null when they can. A stored
 * text that is itself unparseable outranks a reply-specific refusal: no reply
 * could fix it.
 */
export function primaryBlockReason(
  memory: { isLocked: boolean; chunkGroupId: string | null; content: string } | undefined,
  pending: { text: string } | undefined,
  newReply: string | undefined
): PrimaryBlock | null {
  if (memory?.isLocked === true) {
    return 'locked';
  }
  if (memory !== undefined && memory.chunkGroupId !== null) {
    return 'chunked';
  }
  const blocks = [
    memory === undefined ? null : templateBlock(memory.content, newReply),
    pending === undefined ? null : templateBlock(pending.text, newReply),
  ].filter(block => block !== null);
  return blocks.find(block => block !== REPLY_OFF_TEMPLATE) ?? blocks.at(0) ?? null;
}

/** Options for untriggered exchange planning: exclusions, window cap, and log caller label. */
interface UntriggeredPlanOptions extends PlanExclusions {
  maxCreatedAt?: Date;
  caller?: 'edit' | 'reroll';
}

/**
 * Plan the memory sync (or removal) for a reply whose memory has no trigger
 * message id (e.g. a personal weigh-in). Matches by exact pre-edit reply text.
 */
export async function planUntriggeredExchange(
  prisma: MemoryPlanClient,
  row: EditedReplyRow,
  newReply: string | undefined,
  options: UntriggeredPlanOptions = {}
): Promise<ExchangeMemoryPlan> {
  const caller = options.caller ?? 'edit';

  // An empty reply identifies nothing: `contains: ''` matches every untriggered
  // memory, so refuse rather than match them all.
  if (row.content.trim() === '') {
    logger.warn({ rowId: row.id }, `Untriggered memory plan for an empty reply; ${caller} blocked`);
    return { kind: 'blocked', reason: 'ambiguous' };
  }

  const { memories: memoryCandidates, pendings: pendingCandidates } =
    await findUntriggeredMemoryCandidates(prisma, row, row.content, {
      excludeMemoryIds: options.excludeMemoryIds,
      excludePendingIds: options.excludePendingIds,
      maxCreatedAt: options.maxCreatedAt,
    });

  // Any chunk candidate blocks the plan.
  if (memoryCandidates.some(memory => memory.chunkGroupId !== null)) {
    return { kind: 'blocked', reason: 'chunked' };
  }

  const memories = memoryCandidates.filter(memory => storedReply(memory.content) === row.content);
  const pendings = pendingCandidates.filter(
    pending =>
      pendingMessageIds(pending.metadata).length === 0 && storedReply(pending.text) === row.content
  );

  if (memories.length > 1 || pendings.length > 1) {
    logger.warn(
      { rowId: row.id, memoryMatches: memories.length, pendingMatches: pendings.length },
      `Ambiguous untriggered memory match; ${caller} blocked`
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
        `Untriggered exchange memory cannot follow the ${caller}; ${caller} blocked`
      );
    }
    return { kind: 'blocked', reason };
  }

  const memoryIds = memory === undefined ? [] : [memory.id];
  const pendingIds = pending === undefined ? [] : [pending.id];
  return memoryIds.length === 0 && pendingIds.length === 0
    ? { kind: 'none' }
    : { kind: 'sync', memoryIds, pendingIds };
}
