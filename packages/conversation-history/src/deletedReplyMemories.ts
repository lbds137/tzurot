/**
 * Which memory rows a deleted character reply takes with it, found without
 * touching them.
 *
 * A triggered reply's memory keys on the trigger message id. A reply with no
 * trigger (a weigh-in) stores a memory with EMPTY `messageIds`, found by the
 * reply text. The pinned tests are in `deletedReplyMemories.test.ts`.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { findImmediateTriggerRow } from './legacyIncognitoEvidence.js';
import {
  hasProvableStart,
  pendingMessageIds,
  resemblesReply,
  sameReplyText,
  storedReply,
  stripWhitespace,
  UNTRIGGERED_MEMORY_WINDOW_MS,
} from './replyMemoryMatch.js';
import {
  CHUNK_PREFIX_LENGTH,
  findUntriggeredMemoryCandidates,
  UNTRIGGERED_CANDIDATES,
  type UntriggeredCandidates,
} from './untriggeredMemoryCandidates.js';

/** The tables a plan reads, so it can also run on a transaction client. */
type PlanClient = Pick<PrismaClient, 'conversationHistory' | 'memory' | 'pendingMemory'>;

/** Rows read per table for one trigger; a full page may hide more, so it is treated as ambiguous. */
const TRIGGERED_ROWS_TAKE = 50;

export interface DeletedReplyRow {
  id: string;
  content: string;
  channelId: string;
  personaId: string;
  personalityId: string;
  createdAt: Date;
}

export interface DeletedReplyMemoryPlan {
  memoryIds: string[];
  chunkGroupIds: string[];
  pendingIds: string[];
  /**
   * Why something that might be the reply's was left: `ambiguous` outranks
   * `pinned`. `unmatched` means the reply has text and nothing of it was found
   * to delete; `none` covers the rest.
   */
  kept: 'none' | 'unmatched' | 'pinned' | 'ambiguous';
}

/** What one table gives up, and why it holds anything back. */
interface TableChoice {
  ids: string[];
  groupIds: string[];
  pinned: boolean;
  ambiguous: boolean;
}

interface TriggeredRow {
  id: string;
  text: string;
  createdAt: Date;
  isLocked: boolean;
  chunkGroupId: string | null;
}

function nothing(held: Partial<TableChoice> = {}): TableChoice {
  return { ids: [], groupIds: [], pinned: false, ambiguous: false, ...held };
}

/** One row the caller has established is the reply's: forgotten unless pinned. */
function forgetUnlessLocked(rows: { id: string; isLocked: boolean }[]): TableChoice {
  return nothing({
    ids: rows.filter(row => !row.isLocked).map(row => row.id),
    pinned: rows.some(row => row.isLocked),
  });
}

/** Whether a stored exchange text holds this reply; an unparseable text holds none. */
function holdsReply(text: string, reply: string): boolean {
  const stored = storedReply(text);
  return stored !== null && sameReplyText(stored, reply);
}

/** Whether a chunk holds the reply's start, ignoring whitespace. */
function holdsReplyStart(text: string, reply: string): boolean {
  const start = stripWhitespace(reply.slice(0, CHUNK_PREFIX_LENGTH));
  return start !== '' && stripWhitespace(text).includes(start);
}

/** The rules for the rows that share the reply's trigger message. */
function chooseTriggered(rows: TriggeredRow[], reply: string): TableChoice {
  if (rows.length >= TRIGGERED_ROWS_TAKE) {
    return nothing({ ambiguous: true });
  }
  const unchunked = rows.filter(row => row.chunkGroupId === null);
  const groups = [...new Set(rows.flatMap(row => row.chunkGroupId ?? []))];

  if (unchunked.some(row => holdsReply(row.text, reply))) {
    // The reply's own rows, plus orphans too old to belong to a reroll in flight.
    const now = Date.now();
    const taken = unchunked.filter(
      row =>
        holdsReply(row.text, reply) || now - row.createdAt.getTime() > UNTRIGGERED_MEMORY_WINDOW_MS
    );
    // A young non-matching row or a chunk group left behind might be the reply's.
    return { ...forgetUnlessLocked(taken), ambiguous: taken.length < rows.length };
  }
  if (unchunked.length + groups.length > 1) {
    return nothing({ ambiguous: true });
  }
  // A lone row or group may differ from the reply (an edit, a lost tail), but it
  // has to start like it: the trigger lookup can bind to the wrong user turn,
  // and then the row belongs to another exchange.
  if (groups.length === 1) {
    return hasProvableStart(reply) && rows.some(row => holdsReplyStart(row.text, reply))
      ? nothing({ groupIds: groups })
      : nothing({ ambiguous: true });
  }
  const unrelated = unchunked.some(row => !resemblesReply(storedReply(row.text) ?? '', reply));
  return unrelated ? nothing({ ambiguous: true }) : forgetUnlessLocked(unchunked);
}

function chooseUntriggeredMemory(
  candidates: UntriggeredCandidates['memories'],
  reply: string
): TableChoice {
  if (candidates.length >= UNTRIGGERED_CANDIDATES) {
    return nothing({ ambiguous: true });
  }
  const exact = candidates.filter(
    row => row.chunkGroupId === null && holdsReply(row.content, reply)
  );
  if (exact.length > 0) {
    return exact.length === 1 ? forgetUnlessLocked(exact) : nothing({ ambiguous: true });
  }
  // The query's `contains` is only a prefilter, so the prefix is checked again here.
  const groups = [
    ...new Set(
      candidates.flatMap(row =>
        holdsReplyStart(row.content, reply) ? (row.chunkGroupId ?? []) : []
      )
    ),
  ];
  if (groups.length === 0) {
    return nothing();
  }
  return groups.length === 1 && hasProvableStart(reply)
    ? nothing({ groupIds: groups })
    : nothing({ ambiguous: true });
}

function chooseUntriggeredPending(
  candidates: UntriggeredCandidates['pendings'],
  reply: string
): TableChoice {
  if (candidates.length >= UNTRIGGERED_CANDIDATES) {
    return nothing({ ambiguous: true });
  }
  const exact = candidates.filter(
    row => pendingMessageIds(row.metadata).length === 0 && holdsReply(row.text, reply)
  );
  return exact.length > 1
    ? nothing({ ambiguous: true })
    : nothing({ ids: exact.map(row => row.id) });
}

/** A pin on any chunk keeps the whole group, so each group is checked before it is planned. */
async function dropPinnedGroups(prisma: PlanClient, choice: TableChoice): Promise<TableChoice> {
  const groupIds: string[] = [];
  let pinned = choice.pinned;
  for (const chunkGroupId of choice.groupIds) {
    const locked = await prisma.memory.findFirst({
      where: { chunkGroupId, visibility: 'normal', isLocked: true },
      select: { id: true },
    });
    if (locked === null) {
      groupIds.push(chunkGroupId);
    } else {
      pinned = true;
    }
  }
  return { ...choice, groupIds, pinned };
}

async function chooseByTrigger(
  prisma: PlanClient,
  row: DeletedReplyRow,
  triggerIds: string[]
): Promise<[TableChoice, TableChoice]> {
  const scope = { personaId: row.personaId, personalityId: row.personalityId };
  // Pending rows first, for the reason given in `findUntriggeredMemoryCandidates`.
  const pendings = await prisma.pendingMemory.findMany({
    where: {
      ...scope,
      OR: triggerIds.map(id => ({ metadata: { path: ['messageIds'], array_contains: [id] } })),
    },
    select: { id: true, text: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: TRIGGERED_ROWS_TAKE,
  });
  const memories = await prisma.memory.findMany({
    where: {
      ...scope,
      messageIds: { hasSome: triggerIds },
      visibility: 'normal',
      type: 'memory',
      isSummarized: false,
    },
    select: { id: true, content: true, isLocked: true, chunkGroupId: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: TRIGGERED_ROWS_TAKE,
  });
  return [
    chooseTriggered(
      memories.map(memory => ({ ...memory, text: memory.content })),
      row.content
    ),
    chooseTriggered(
      pendings.map(pending => ({ ...pending, isLocked: false, chunkGroupId: null })),
      row.content
    ),
  ];
}

async function chooseByReplyText(
  prisma: PlanClient,
  row: DeletedReplyRow
): Promise<[TableChoice, TableChoice]> {
  // An empty reply identifies nothing: `contains: ''` would match every memory.
  if (row.content.trim() === '') {
    return [nothing(), nothing()];
  }
  // Only the start is looked up: past it, the stored reply may hold a newline
  // this row lost. Not covered: a newline lost inside the start hides the memory.
  const { memories, pendings } = await findUntriggeredMemoryCandidates(
    prisma,
    row,
    row.content.slice(0, CHUNK_PREFIX_LENGTH)
  );
  return [
    chooseUntriggeredMemory(memories, row.content),
    chooseUntriggeredPending(pendings, row.content),
  ];
}

function keptReason(choices: TableChoice[], reply: string): DeletedReplyMemoryPlan['kept'] {
  if (choices.some(choice => choice.ambiguous)) {
    return 'ambiguous';
  }
  if (choices.some(choice => choice.pinned)) {
    return 'pinned';
  }
  const planned = choices.some(choice => choice.ids.length + choice.groupIds.length > 0);
  return planned || reply.trim() === '' ? 'none' : 'unmatched';
}

/** Plan what forgetting `row` removes. Read-only; a database error propagates. */
export async function planDeletedReplyMemories(
  prisma: PlanClient,
  row: DeletedReplyRow
): Promise<DeletedReplyMemoryPlan> {
  const trigger = await findImmediateTriggerRow(prisma, {
    channelId: row.channelId,
    personalityId: row.personalityId,
    personaId: row.personaId,
    createdAt: row.createdAt,
  });
  const [memory, pending] =
    trigger === null
      ? await chooseByReplyText(prisma, row)
      : await chooseByTrigger(prisma, row, trigger.discordMessageId);
  const checked = await dropPinnedGroups(prisma, memory);
  return {
    memoryIds: checked.ids,
    chunkGroupIds: checked.groupIds,
    pendingIds: pending.ids,
    kept: keptReason([checked, pending], row.content),
  };
}
