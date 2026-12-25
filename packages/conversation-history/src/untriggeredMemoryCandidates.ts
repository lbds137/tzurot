/**
 * The bounded read for the memories of a reply that has no trigger message (a
 * weigh-in), which stores a memory with EMPTY `messageIds`. Shared by the
 * reroll plan and the deleted-reply plan.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { truncateToUtf16Units } from '@tzurot/common-types/utils/codePointTruncation';
import { escapeLikeWildcards } from '@tzurot/common-types/utils/likeEscape';

/** Candidates read per table, after the reply-text prefilter; more than one exact match is ambiguous. */
export const UNTRIGGERED_CANDIDATES = 3;

/**
 * How much of the reply's start identifies a chunk group of an untriggered
 * memory: chunk texts are slices of the whole exchange, so no chunk holds the
 * whole reply. Not verified: a chunk boundary inside the first characters of
 * the reply would hide the group (then the plan finds nothing to block).
 */
export const CHUNK_PREFIX_LENGTH = 80;

/**
 * The reply's start as chunk groups are looked up by it. It never ends in half
 * a surrogate pair, which would not match the stored pair.
 */
export function chunkPrefix(reply: string): string {
  return truncateToUtf16Units(reply, CHUNK_PREFIX_LENGTH);
}

export interface UntriggeredCandidates {
  memories: { id: string; content: string; isLocked: boolean; chunkGroupId: string | null }[];
  pendings: { id: string; text: string; metadata: unknown }[];
}

/**
 * Candidate rows holding `prefilterText`, which is the reply or its start. The
 * prefilter is not the match: the caller still has to compare the stored
 * reply. The caller must refuse an empty reply first, which would match every
 * untriggered memory.
 */
export async function findUntriggeredMemoryCandidates(
  prisma: Pick<PrismaClient, 'memory' | 'pendingMemory'>,
  row: {
    content: string;
    channelId: string;
    personaId: string;
    personalityId: string;
    createdAt: Date;
  },
  prefilterText: string,
  excluded: {
    excludeMemoryIds?: string[];
    excludePendingIds?: string[];
    maxCreatedAt?: Date;
  } = {}
): Promise<UntriggeredCandidates> {
  // Open-ended by default: a committed reroll keeps the old row's createdAt
  // while its memory is stamped at store time, so the memory of a row rerolled
  // N times can sit arbitrarily far after `row.createdAt`. Callers on a
  // fallback path can pass `maxCreatedAt` to bound the window tightly. The
  // reply-text prefilter and the callers' own reply match keep the read narrow.
  const window = { gte: row.createdAt, lte: excluded.maxCreatedAt ?? new Date() };
  const excludedMemory = excluded.excludeMemoryIds ?? [];
  const excludedPending = excluded.excludePendingIds ?? [];
  // `contains` reads `%`, `_` and `\` as LIKE syntax. Escaping comes after the
  // slice, which could otherwise cut an escape pair.
  const whole = escapeLikeWildcards(prefilterText);
  const start = escapeLikeWildcards(chunkPrefix(row.content));

  // Pending rows first: a retry turns a pending row into a memory, so one that
  // finishes between the two reads is seen as a memory, not missed in both.
  const pendings = await prisma.pendingMemory.findMany({
    where: {
      personaId: row.personaId,
      personalityId: row.personalityId,
      createdAt: window,
      metadata: { path: ['channelId'], equals: row.channelId },
      text: { contains: whole },
      ...(excludedPending.length > 0 && { id: { notIn: excludedPending } }),
    },
    select: { id: true, text: true, metadata: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: UNTRIGGERED_CANDIDATES,
  });
  const memories = await prisma.memory.findMany({
    where: {
      personaId: row.personaId,
      personalityId: row.personalityId,
      channelId: row.channelId,
      visibility: 'normal',
      type: 'memory',
      isSummarized: false,
      messageIds: { isEmpty: true },
      createdAt: window,
      // A chunked memory never holds the whole reply: find its chunks by the
      // reply's start.
      OR: [
        { content: { contains: whole } },
        { chunkGroupId: { not: null }, content: { contains: start } },
      ],
      ...(excludedMemory.length > 0 && { id: { notIn: excludedMemory } }),
    },
    select: { id: true, content: true, isLocked: true, chunkGroupId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: UNTRIGGERED_CANDIDATES,
  });
  return { memories, pendings };
}
