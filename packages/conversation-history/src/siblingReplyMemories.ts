/**
 * The memories a deleted reply left under the OTHER messages it answered: a
 * coalesced reply stores one memory (or pending row) per message, under that
 * message's persona and Discord id, each with the same reply text. Every user
 * message in the held-message window is a candidate, so a live reply with the
 * same text holds matches back (`liveTwins.ts`). The rules are pinned in
 * `siblingReplyMemories.test.ts`.
 */

import { findLiveTwin, holdBackForTwin } from './liveTwins.js';
import {
  hasProvableStart,
  holdsReply,
  holdsReplyStart,
  pendingMessageIds,
} from './replyMemoryMatch.js';
import { findHeldMessageCandidates, type SiblingCandidate } from './siblingCandidates.js';
import {
  forgetUnlessLocked,
  mergeChoices,
  nothing,
  type DeletedReplyRow,
  type PlanClient,
  type TableChoice,
} from './tableChoice.js';

/** Rows read per table for all candidates; a full page may hide more, so nothing is planned from it. */
export const SIBLING_ROWS_TAKE = 200;

interface SiblingRow {
  id: string;
  personaId: string | null;
  messageIds: string[];
  text: string;
  isLocked: boolean;
  chunkGroupId: string | null;
}

/**
 * The reply's rows among those one candidate owns. A row without this exact
 * reply belongs to another exchange: ignored, not ambiguous.
 */
function chooseForCandidate(rows: SiblingRow[], reply: string): TableChoice {
  // Several matches are all the reply's (a retry's duplicates).
  const unchunked = forgetUnlessLocked(
    rows.filter(row => row.chunkGroupId === null && holdsReply(row.text, reply))
  );
  const groups = [
    ...new Set(
      rows.flatMap(row => (holdsReplyStart(row.text, reply) ? (row.chunkGroupId ?? []) : []))
    ),
  ];
  if (groups.length === 0) {
    return unchunked;
  }
  return groups.length === 1 && hasProvableStart(reply)
    ? { ...unchunked, groupIds: groups }
    : { ...unchunked, ambiguous: true };
}

function chooseSibling(
  rows: SiblingRow[],
  candidates: SiblingCandidate[],
  reply: string
): TableChoice {
  if (rows.length >= SIBLING_ROWS_TAKE) {
    return nothing({ ambiguous: true });
  }
  return mergeChoices(
    ...candidates.map(candidate =>
      chooseForCandidate(
        // The persona and a message id must be the SAME candidate's; the query
        // alone would accept one persona with another's message.
        rows.filter(
          row =>
            row.personaId === candidate.personaId &&
            row.messageIds.some(id => candidate.discordMessageId.includes(id))
        ),
        reply
      )
    )
  );
}

/** Read both tables for the candidates and choose, as `[memories, pendings]`. */
async function chooseFromTables(
  prisma: PlanClient,
  row: DeletedReplyRow,
  candidates: SiblingCandidate[]
): Promise<[TableChoice, TableChoice]> {
  const scope = {
    personalityId: row.personalityId,
    personaId: { in: [...new Set(candidates.map(candidate => candidate.personaId))] },
  };
  const messageIds = [...new Set(candidates.flatMap(candidate => candidate.discordMessageId))];
  // No reply-text prefilter: a stored reply can differ from the history row by
  // a newline, which would hide it.
  // Pending rows first, for the reason given in `findUntriggeredMemoryCandidates`.
  const pendings = await prisma.pendingMemory.findMany({
    where: {
      ...scope,
      OR: messageIds.map(id => ({ metadata: { path: ['messageIds'], array_contains: [id] } })),
    },
    select: { id: true, personaId: true, text: true, metadata: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: SIBLING_ROWS_TAKE,
  });
  const memories = await prisma.memory.findMany({
    where: {
      ...scope,
      messageIds: { hasSome: messageIds },
      visibility: 'normal',
      type: 'memory',
      isSummarized: false,
    },
    select: {
      id: true,
      personaId: true,
      messageIds: true,
      content: true,
      isLocked: true,
      chunkGroupId: true,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: SIBLING_ROWS_TAKE,
  });
  return [
    chooseSibling(
      memories.map(memory => ({ ...memory, text: memory.content })),
      candidates,
      row.content
    ),
    chooseSibling(
      pendings.map(pending => ({
        ...pending,
        messageIds: pendingMessageIds(pending.metadata),
        isLocked: false,
        chunkGroupId: null,
      })),
      candidates,
      row.content
    ),
  ];
}

/**
 * Plan the sibling memories and pending rows of `row`, as `[memories,
 * pendings]`. `alsoForgottenIds` are replies being forgotten in the same pass,
 * which do not count as live twins. A truncated candidate read still gives up
 * what it matched, and is ambiguous. Read-only; a database error propagates.
 * Chunk groups are not checked for a pin here: the caller does that over the
 * merged choice.
 */
export async function planSiblingReplyMemories(
  prisma: PlanClient,
  row: DeletedReplyRow,
  primaryTriggerIds: string[],
  alsoForgottenIds: string[] = []
): Promise<[TableChoice, TableChoice]> {
  // An empty reply identifies nothing.
  if (row.content.trim() === '') {
    return [nothing(), nothing()];
  }
  const { candidates, truncated } = await findHeldMessageCandidates(prisma, row, primaryTriggerIds);
  if (candidates.length === 0) {
    return [nothing({ ambiguous: truncated }), nothing({ ambiguous: truncated })];
  }
  let [memories, pendings] = await chooseFromTables(prisma, row, candidates);
  const found = [memories, pendings].some(
    choice => choice.ids.length > 0 || choice.groupIds.length > 0 || choice.pinned
  );
  if (found) {
    const twin = await findLiveTwin(prisma, row, alsoForgottenIds);
    [memories, pendings] = [holdBackForTwin(memories, twin), holdBackForTwin(pendings, twin)];
  }
  if (truncated) {
    return [
      { ...memories, ambiguous: true },
      { ...pendings, ambiguous: true },
    ];
  }
  return [memories, pendings];
}
