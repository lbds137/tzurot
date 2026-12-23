/**
 * Row locks on conversation history, taken in one order.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';

/** Lock the history rows of `ids` for the rest of the transaction, in id order. */
export async function lockHistoryRows(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ids: string[]
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await tx.$queryRaw`SELECT id FROM conversation_history WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
}
