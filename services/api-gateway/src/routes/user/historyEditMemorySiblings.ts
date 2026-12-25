/**
 * Sibling lookup for the exchange-memory plan: the other memories of one
 * coalesced reply.
 *
 * A coalesced reply answers several trigger messages (other users', and the
 * replier's own earlier ones), each with its own memory and pending row. This
 * module loads the rows the candidate triggers may own (the candidates come
 * from `findSiblingCandidates`); the planner (`historyEditMemory.ts`) decides
 * which of them follow the edit.
 */

import { type SiblingCandidate } from '@tzurot/conversation-history';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';

/** Rows read per sibling candidate; more than one match for a candidate is ambiguous. */
export const SIBLING_ROWS_PER_CANDIDATE = 3;

/** The edited reply row, as selected by the edit route's lookup. */
export interface EditedReplyRow {
  id: string;
  /**
   * The reply text as stored BEFORE the edit. Sibling memories are matched on
   * it, so a re-plan after the history write must still carry the pre-edit text.
   */
  content: string;
  channelId: string;
  personaId: string;
  personalityId: string;
  createdAt: Date;
}

/**
 * `off-template`: the stored text does not parse. `reply-off-template`: it
 * parses as stored, but not with the new reply in it.
 */
export type MemorySyncBlockReason =
  'locked' | 'other-locked' | 'chunked' | 'ambiguous' | 'off-template' | 'reply-off-template';

/** Rows to rewrite, the edited user's own first. */
export type ExchangeMemoryPlan =
  | { kind: 'none' }
  | { kind: 'sync'; memoryIds: string[]; pendingIds: string[] }
  | { kind: 'blocked'; reason: MemorySyncBlockReason };

/** What the primary plan already covers; siblings must not count it again. */
export interface PrimaryCoverage {
  triggerIds: string[];
  memoryId: string | undefined;
  pendingId: string | undefined;
}

/** Rows a caller wants left out of every plan query (a reroll's new rows). */
export interface PlanExclusions {
  excludeMemoryIds?: string[];
  excludePendingIds?: string[];
}

/** The tables a memory plan reads, so a plan can also run on a transaction client. */
export type MemoryPlanClient = Pick<
  PrismaClient,
  'conversationHistory' | 'memory' | 'pendingMemory'
>;

/**
 * The `id` filter that leaves out `own` (a row the primary plan holds) and the
 * caller's excluded ids; undefined when there is nothing to leave out.
 */
export function idExclusion(
  own: string | undefined,
  excluded: string[] | undefined
): { not: string } | { notIn: string[] } | undefined {
  const extra = excluded ?? [];
  if (extra.length === 0) {
    return own === undefined ? undefined : { not: own };
  }
  return { notIn: own === undefined ? extra : [...extra, own] };
}

/** Why a sibling row cannot be rewritten (or removed), or null when it can. */
export type SiblingBlocker = 'locked' | 'other-locked' | 'chunked' | null;

/**
 * A locked memory of the turn's own persona is `locked`; anyone else's is
 * `other-locked`.
 */
export function memoryBlocker(
  memory: { personaId: string | null; isLocked: boolean; chunkGroupId: string | null },
  turnPersonaId: string
): SiblingBlocker {
  if (memory.isLocked) {
    return memory.personaId === turnPersonaId ? 'locked' : 'other-locked';
  }
  return memory.chunkGroupId === null ? null : 'chunked';
}

export interface SiblingRows {
  memories: {
    id: string;
    personaId: string | null;
    messageIds: string[];
    content: string;
    isLocked: boolean;
    chunkGroupId: string | null;
  }[];
  pendings: { id: string; personaId: string | null; text: string; metadata: unknown }[];
}

/**
 * One batched read per table of the rows the candidates may own. `replyText`
 * narrows the read to rows whose text contains it (the planner still matches
 * the reply exactly), so `take` cannot cut the real row off behind rows of
 * other exchanges.
 */
export async function loadSiblingRows(
  prisma: MemoryPlanClient,
  personalityId: string,
  candidates: SiblingCandidate[],
  primary: PrimaryCoverage,
  options: PlanExclusions & { replyText?: string } = {}
): Promise<SiblingRows> {
  const { replyText, ...exclusions } = options;
  const take = candidates.length * SIBLING_ROWS_PER_CANDIDATE;
  // The primary plan already holds its own rows; one keyed on several
  // triggers must not come back as a sibling (and read as ambiguous).
  const memoryId = idExclusion(primary.memoryId, exclusions.excludeMemoryIds);
  const pendingId = idExclusion(primary.pendingId, exclusions.excludePendingIds);
  // Pending rows first: a retry turns a pending row into a memory, so one that
  // finishes between the two reads is seen as a memory, not missed in both.
  const pendings = await prisma.pendingMemory.findMany({
    where: {
      personalityId,
      ...(pendingId !== undefined && { id: pendingId }),
      ...(replyText !== undefined && { text: { contains: replyText } }),
      OR: candidates.flatMap(candidate =>
        candidate.discordMessageId.map(id => ({
          personaId: candidate.personaId,
          metadata: { path: ['messageIds'], array_contains: [id] },
        }))
      ),
    },
    select: { id: true, personaId: true, text: true, metadata: true },
    take,
  });
  const memories = await prisma.memory.findMany({
    where: {
      personalityId,
      visibility: 'normal',
      type: 'memory',
      isSummarized: false,
      ...(memoryId !== undefined && { id: memoryId }),
      ...(replyText !== undefined && { content: { contains: replyText } }),
      OR: candidates.map(candidate => ({
        personaId: candidate.personaId,
        messageIds: { hasSome: candidate.discordMessageId },
      })),
    },
    select: {
      id: true,
      personaId: true,
      messageIds: true,
      content: true,
      isLocked: true,
      chunkGroupId: true,
    },
    take,
  });
  return { memories, pendings };
}
