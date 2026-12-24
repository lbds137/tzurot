/**
 * Whether the user message that triggered a turn has been deleted.
 *
 * A turn's memory is stored after its reply, so a user can delete the trigger
 * message while the reply is still generating. The forget step then soft-deletes
 * the history row and removes the pending rows it finds; a memory stored after
 * that would survive with nothing left to find it. The store path asks this
 * guard first and stores nothing for a deleted turn.
 *
 * The read is `FOR SHARE`, and that is load-bearing: a plain read would see the
 * row still live while an uncommitted delete already holds the row lock past its
 * pending-row step. With `FOR SHARE` the read waits for that delete to commit and
 * then returns the soft-deleted row. Pinned by the real-Postgres test
 * `stores nothing when an uncommitted delete commits while the check waits` in
 * `tests/e2e/deletedTurnMemory.integration.test.ts`.
 *
 * The client is structural, as `lockHistoryRows.ts` is. The function throws on a
 * database error; each caller decides what that means for its store.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';

export interface DeletedTurnQuery {
  personaId: string;
  personalityId: string;
  /** Discord message ids of the trigger; empty for a turn with no trigger message. */
  messageIds: string[];
}

/**
 * True only when history rows of the turn exist and every one is soft-deleted.
 * No row is not a deletion (retention removed it, or it was never stored), and a
 * live row beside a dead one means the turn lives.
 */
export async function isTurnDeleted(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  { personaId, personalityId, messageIds }: DeletedTurnQuery
): Promise<boolean> {
  const ids = messageIds.filter(id => id.length > 0);
  if (ids.length === 0) {
    return false;
  }
  const rows = await db.$queryRaw<{ id: string; deleted_at: Date | null }[]>`
    SELECT id, deleted_at FROM conversation_history
    WHERE persona_id = ${personaId}::uuid
      AND personality_id = ${personalityId}::uuid
      AND discord_message_id && ${ids}::text[]
    ORDER BY id
    FOR SHARE
  `;
  return rows.length > 0 && rows.every(row => row.deleted_at !== null);
}
