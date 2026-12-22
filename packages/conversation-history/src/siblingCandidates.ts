/**
 * The other trigger messages a coalesced reply may have answered. Shared by the
 * gateway's exchange-memory plan and the deleted-reply plan; the query
 * arguments are pinned in `siblingCandidates.test.ts`.
 */

import { COALESCING, MessageRole } from '@tzurot/common-types/constants/message';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';

/** The part of a reply row the candidate search anchors on. */
export interface SiblingAnchorRow {
  channelId: string;
  personalityId: string;
  createdAt: Date;
}

/**
 * A trigger (user) row the coalesced reply may have answered: the same user's
 * earlier message or another user's.
 */
export interface SiblingCandidate {
  personaId: string;
  discordMessageId: string[];
}

/**
 * Trigger rows a coalesced reply may have answered besides the primary one:
 * user rows of this channel and personality (any persona, the editor's own
 * earlier messages included), after the personality's previous reply (or, with
 * none, within the coalescing hold deadline) and before this one. The primary
 * trigger is excluded in the query (`NOT`), so `take` bounds real candidates.
 * Soft-deleted rows are kept: a deleted message's memory can still be live
 * (see `findImmediateTriggerRow`), and the exact-reply match still guards.
 */
export async function findSiblingCandidates(
  prisma: Pick<PrismaClient, 'conversationHistory'>,
  row: SiblingAnchorRow,
  primaryTriggerIds: string[]
): Promise<SiblingCandidate[]> {
  const { channelId, personalityId } = row;
  const previousReply = await prisma.conversationHistory.findFirst({
    where: {
      channelId,
      personalityId,
      role: MessageRole.Assistant,
      createdAt: { lt: row.createdAt },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { createdAt: true },
  });
  const after =
    previousReply?.createdAt ?? new Date(row.createdAt.getTime() - COALESCING.HOLD_DEADLINE_MS);

  const triggers = await prisma.conversationHistory.findMany({
    where: {
      channelId,
      personalityId,
      role: MessageRole.User,
      createdAt: { lt: row.createdAt, gt: after },
      ...(primaryTriggerIds.length > 0 && {
        NOT: { discordMessageId: { hasSome: primaryTriggerIds } },
      }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { personaId: true, discordMessageId: true },
    take: COALESCING.MAX_SKIPPED_MESSAGES,
  });
  return triggers.filter(trigger => trigger.discordMessageId.length > 0);
}
