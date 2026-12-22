/**
 * The chunk groups a pin protects, and the filter that leaves them alone. A pin
 * on any chunk keeps the whole group. Pinned in `pinnedChunkGroups.test.ts`.
 */

import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';

/** Pinned chunks read per page while looking for the groups a pin protects. */
export const PINNED_ROWS_TAKE = 50;

/**
 * The chunk groups with a pinned chunk among those the given groups and the
 * groups of the given messages could reach. Empty inputs issue no query.
 */
export async function pinnedChunkGroups(
  prisma: Pick<PrismaClient, 'memory'>,
  chunkGroupIds: string[],
  discordIds: string[]
): Promise<string[]> {
  if (chunkGroupIds.length === 0 && discordIds.length === 0) {
    return [];
  }
  const found = new Set<string>();
  let pageSize: number;
  // Each full page adds at least one new group, and the next read excludes those
  // found, so none is lost on a full page.
  do {
    const rows = await prisma.memory.findMany({
      where: {
        visibility: 'normal',
        isLocked: true,
        chunkGroupId: { not: null, notIn: [...found] },
        OR: [{ chunkGroupId: { in: chunkGroupIds } }, { messageIds: { hasSome: discordIds } }],
      },
      select: { chunkGroupId: true },
      orderBy: { id: 'asc' },
      take: PINNED_ROWS_TAKE,
    });
    for (const { chunkGroupId } of rows) {
      if (chunkGroupId !== null) {
        found.add(chunkGroupId);
      }
    }
    pageSize = rows.length;
  } while (pageSize === PINNED_ROWS_TAKE);
  return [...found];
}

/** A memory filter leaving every chunk of the pinned groups out of a write. */
export function keepPinnedGroups(pinned: string[]): Prisma.MemoryWhereInput {
  // The null arm is needed because SQL `NOT IN` is never true for NULL.
  return { OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: pinned } }] };
}
