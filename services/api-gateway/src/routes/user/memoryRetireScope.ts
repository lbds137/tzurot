/**
 * The memories a batch delete, purge or forget may retire, and the ones it must
 * keep. A memory stored in several chunks is kept whole: when any chunk is
 * locked, every chunk of its group is kept. The pin read takes the owner scope
 * without the time window, so a locked chunk outside the window still protects
 * its siblings inside it.
 *
 * Every live memory in scope matches exactly one of `deletable` and `kept`.
 */

import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { keepPinnedGroups, pinnedGroupsWithin } from '@tzurot/conversation-history';

export interface RetireScopeParams {
  personaIds: string[];
  personalityId: string;
  /** Limits the live memories to those created at or after this instant. */
  createdAt?: { gte: Date };
}

export interface RetireScope {
  deletable: Prisma.MemoryWhereInput;
  kept: Prisma.MemoryWhereInput;
}

export async function resolveRetireScope(
  prisma: Pick<PrismaClient, 'memory'>,
  { personaIds, personalityId, createdAt }: RetireScopeParams
): Promise<RetireScope> {
  const owner: Prisma.MemoryWhereInput = { personaId: { in: personaIds }, personalityId };
  const pinned = await pinnedGroupsWithin(prisma, owner);
  const live: Prisma.MemoryWhereInput = {
    ...owner,
    ...(createdAt !== undefined ? { createdAt } : {}),
    visibility: 'normal',
  };
  return {
    deletable: { ...live, isLocked: false, AND: [keepPinnedGroups(pinned)] },
    kept: { ...live, OR: [{ isLocked: true }, { chunkGroupId: { in: pinned } }] },
  };
}
