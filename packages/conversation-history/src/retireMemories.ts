/**
 * The one way to retire a memory: delete its waiting pending rows first, then
 * soft-delete the memories. ai-worker's retry inserts a memory only while its
 * pending row exists, so once the pending rows are gone a retry cannot store a
 * memory for a turn that was deleted. Deleting the memories first would leave a
 * window in which a retry still stores one.
 *
 * The functions take structural clients, as `lockHistoryRows.ts` does, because
 * some callers run without a transaction. Every function throws on a DB error;
 * a caller that wants a non-fatal path keeps its own catch.
 *
 * `@tzurot/no-direct-memory-retire` flags literal pending deletes, memory
 * deletes and visibility writes made anywhere else.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';

type PendingDb = Pick<Prisma.TransactionClient, 'pendingMemory'>;
type RawDb = Pick<Prisma.TransactionClient, '$executeRaw'>;
type MemoryDb = Pick<Prisma.TransactionClient, 'memory'>;

/**
 * Proof that the pending step ran first. The class is not exported as a value,
 * so only this module builds one. The `protected` member makes the type nominal:
 * no object literal passes as it. A `private` one would trip `noUnusedLocals`.
 */
class PendingsSettledProof {
  protected readonly settled = true;
  readonly count: number;
  /** Why no delete ran here; null for a delete that ran. */
  readonly reason: string | null;

  constructor(count: number, reason: string | null) {
    this.count = count;
    this.reason = reason;
  }
}

export type PendingsSettled = PendingsSettledProof;

/** Delete the waiting pending rows matching `where`. */
export async function deletePendings(
  db: PendingDb,
  where: Prisma.PendingMemoryWhereInput
): Promise<PendingsSettled> {
  const { count } = await db.pendingMemory.deleteMany({ where });
  return new PendingsSettledProof(count, null);
}

/**
 * Delete the pending rows of the given Discord messages, within a character and,
 * when `personaId` is set, a persona. The caller decides the scope and whether a
 * delete is wanted; this runs the statement as given.
 */
export async function deletePendingsOfMessages(
  db: RawDb,
  {
    messageIds,
    personalityId,
    personaId,
  }: { messageIds: string[]; personalityId: string | null; personaId: string | null }
): Promise<PendingsSettled> {
  // The type check keeps `?|` to arrays: it also matches object keys and scalar strings.
  const deleted = await db.$executeRaw`
      DELETE FROM pending_memories
      WHERE jsonb_typeof(metadata->'messageIds') = 'array'
        AND metadata->'messageIds' ?| ${messageIds}::text[]
        AND (${personalityId}::uuid IS NULL OR personality_id = ${personalityId}::uuid)
        AND (${personaId}::uuid IS NULL OR persona_id = ${personaId}::uuid)
    `;
  return new PendingsSettledProof(deleted, null);
}

/**
 * Delete the pending rows among `ids` that belong to `personalityId` and to a
 * persona `ownerId` owns. Pending rows have no persona relation in the schema,
 * so the owner limit is a subquery on `personas`. The limit is a security
 * boundary, because the ids come from a request body.
 */
export async function deletePendingsOfOwner(
  db: RawDb,
  { ids, personalityId, ownerId }: { ids: string[]; personalityId: string; ownerId: string }
): Promise<PendingsSettled> {
  const deleted = await db.$executeRaw`
      DELETE FROM pending_memories
      WHERE id = ANY(${ids}::uuid[])
        AND personality_id = ${personalityId}::uuid
        AND persona_id IN (SELECT id FROM personas WHERE owner_id = ${ownerId}::uuid)
    `;
  return new PendingsSettledProof(deleted, null);
}

/**
 * A settled step for a caller with no pending rows to delete, or whose rows an
 * earlier step deleted. `reason` is for the reader at the call site.
 */
export function pendingsLeft(reason: string): PendingsSettled {
  return new PendingsSettledProof(0, reason);
}

/**
 * Soft-delete the memories matching `where`, and return how many changed.
 *
 * `isLocked: false` is always added: a pinned memory is never retired here.
 * The `settled` argument is the type-level proof that the pending step ran
 * first; the function does not read it.
 *
 * Deliberately NOT done here:
 * - no `visibility` filter is added, so a caller that wants only live rows
 *   passes `visibility: 'normal'` itself. A reroll compares the count with the
 *   ids it planned, and a filter would change that answer;
 * - the other chunks of a pinned group are not kept. Callers that need that pass
 *   `keepPinnedGroups` in `where`;
 * - the fact cascade (`propagateDeletionToFacts`) is not run. It is the caller's,
 *   after its transaction commits.
 */
export async function retireMemories(
  db: MemoryDb,
  _settled: PendingsSettled,
  where: Prisma.MemoryWhereInput
): Promise<number> {
  const { count } = await db.memory.updateMany(retireArgs(where));
  return count;
}

/**
 * The same retire as `retireMemories`, returning the `personalityId` of each
 * memory it changed. `where` and `data` come from one place, so the two
 * functions cannot drift.
 */
export async function retireMemoriesReturning(
  db: MemoryDb,
  _settled: PendingsSettled,
  where: Prisma.MemoryWhereInput
): Promise<{ personalityId: string }[]> {
  return db.memory.updateManyAndReturn({
    ...retireArgs(where),
    select: { personalityId: true },
  });
}

/** The shared where and data of both retire functions. */
function retireArgs(where: Prisma.MemoryWhereInput): {
  where: Prisma.MemoryWhereInput;
  data: { visibility: 'deleted' };
} {
  return {
    where: { ...where, isLocked: false },
    data: { visibility: 'deleted' },
  };
}
