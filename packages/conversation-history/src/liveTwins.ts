/**
 * Whether another reply that is still live carries the text of a reply being
 * deleted: a memory found only by that text could be the live one's.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { holdsReplyStart, sameReplyText } from './replyMemoryMatch.js';
import { HELD_MESSAGE_WINDOW_MS } from './siblingCandidates.js';
import { nothing, type DeletedReplyRow, type TableChoice } from './tableChoice.js';

/** Live replies read per check; a full page may hide a twin. */
export const LIVE_TWINS_TAKE = 200;

/** 'exact' also covers a full page, which cannot prove there is no twin. */
export type LiveTwin = 'none' | 'start' | 'exact';

/** Look for a live twin of `row`, leaving out it and `alsoForgottenIds`. */
export async function findLiveTwin(
  prisma: Pick<PrismaClient, 'conversationHistory'>,
  row: DeletedReplyRow,
  alsoForgottenIds: string[]
): Promise<LiveTwin> {
  const created = row.createdAt.getTime();
  // Both sides of the window: a reply's createdAt is stamped from its trigger,
  // before generation, so a reply to an earlier message can carry a later one.
  const replies = await prisma.conversationHistory.findMany({
    where: {
      channelId: row.channelId,
      personalityId: row.personalityId,
      role: MessageRole.Assistant,
      deletedAt: null,
      id: { notIn: [...new Set([row.id, ...alsoForgottenIds])] },
      createdAt: {
        gte: new Date(created - HELD_MESSAGE_WINDOW_MS),
        lte: new Date(created + HELD_MESSAGE_WINDOW_MS),
      },
    },
    select: { content: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: LIVE_TWINS_TAKE,
  });
  // Compared here, not in the query: stored texts may differ in whitespace.
  if (
    replies.length >= LIVE_TWINS_TAKE ||
    replies.some(reply => sameReplyText(reply.content, row.content))
  ) {
    return 'exact';
  }
  // The predicate chunk matching uses. `resemblesReply` needs 80 non-whitespace
  // characters, so it would miss pairs that the chunk match confuses.
  return replies.some(reply => holdsReplyStart(reply.content, row.content)) ? 'start' : 'none';
}

/**
 * What a table still gives up beside a live twin: nothing beside an exact one,
 * and no chunk group beside one that only starts the same.
 */
export function holdBackForTwin(choice: TableChoice, twin: LiveTwin): TableChoice {
  if (twin === 'exact') {
    return nothing({ ambiguous: true });
  }
  if (twin === 'start' && choice.groupIds.length > 0) {
    return { ...choice, groupIds: [], ambiguous: true };
  }
  return choice;
}
