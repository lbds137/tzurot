/**
 * The other trigger messages a coalesced reply may have answered:
 * `findSiblingCandidates` for the gateway's exchange-memory plan,
 * `findHeldMessageCandidates` for the deleted-reply plan. The query arguments
 * are pinned in `siblingCandidates.test.ts`.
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
 * How far back a held message can sit from the reply that answered it: one hold
 * deadline plus room for the save drain that can follow it.
 */
export const HELD_MESSAGE_WINDOW_MS = COALESCING.HOLD_DEADLINE_MS + 60_000;

/** User rows read for one reply's held messages; a full page may hide more. */
export const HELD_MESSAGES_TAKE = 50;

/**
 * The bounded read of the user rows before `row` and after `after`, without the
 * primary trigger. Returns the raw rows.
 */
async function readUserRows(
  prisma: Pick<PrismaClient, 'conversationHistory'>,
  row: SiblingAnchorRow,
  after: Date,
  primaryTriggerIds: string[],
  take: number
): Promise<SiblingCandidate[]> {
  return prisma.conversationHistory.findMany({
    where: {
      channelId: row.channelId,
      personalityId: row.personalityId,
      role: MessageRole.User,
      createdAt: { lt: row.createdAt, gt: after },
      ...(primaryTriggerIds.length > 0 && {
        NOT: { discordMessageId: { hasSome: primaryTriggerIds } },
      }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { personaId: true, discordMessageId: true },
    take,
  });
}

/** A row without a Discord id cannot be matched to a memory. */
function withDiscordId(rows: SiblingCandidate[]): SiblingCandidate[] {
  return rows.filter(candidate => candidate.discordMessageId.length > 0);
}

/**
 * Trigger rows a coalesced reply may have answered besides the primary one:
 * user rows of this channel and personality (any persona, the editor's own
 * earlier messages included), after the personality's previous reply (or, with
 * none, within the coalescing hold deadline) and before this one. The primary
 * trigger is excluded in the query (`NOT`), so `take` bounds real candidates.
 * Soft-deleted rows are kept: a deleted message's memory can still be live
 * (see `findImmediateTriggerRow`), and the exact-reply match still guards.
 * The previous-reply bound stays because the gateway callers have no check for
 * another live reply with the same text.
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

  return withDiscordId(
    await readUserRows(prisma, row, after, primaryTriggerIds, COALESCING.MAX_SKIPPED_MESSAGES)
  );
}

/**
 * Like `findSiblingCandidates`, over the whole held-message window, with no
 * previous-reply bound: a mention or attachment reply is never held and can
 * land between a held message and the reply that answered it. The caller must
 * therefore check for live twins (`liveTwins.ts`). `truncated` says the read
 * filled its page.
 */
export async function findHeldMessageCandidates(
  prisma: Pick<PrismaClient, 'conversationHistory'>,
  row: SiblingAnchorRow,
  primaryTriggerIds: string[]
): Promise<{ candidates: SiblingCandidate[]; truncated: boolean }> {
  const after = new Date(row.createdAt.getTime() - HELD_MESSAGE_WINDOW_MS);
  const rows = await readUserRows(prisma, row, after, primaryTriggerIds, HELD_MESSAGES_TAKE);
  return { candidates: withDiscordId(rows), truncated: rows.length >= HELD_MESSAGES_TAKE };
}
