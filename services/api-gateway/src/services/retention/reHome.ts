/**
 * Orphaned-character re-homing (Retention Phase 2 D11 & Self-Serve Retention).
 *
 * Neither a retention purge nor a self-serve account deletion deletes a user's
 * characters out from under the people still using them. Before the account
 * cascade runs, each owned character with CROSS-USER reach is re-pointed at
 * the Orphaned-Characters sentinel, so it survives the delete along with every
 * other user's memories, history, and facts on it. Characters nobody else
 * touches die with the account — that is the data-minimization half of the
 * same decision.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';
import { findCrossUserReachIds } from './crossUserReach.js';

export interface OwnedCharacter {
  id: string;
  name: string;
  slug: string;
}

export interface ReHomeResult {
  /** The characters that should still cascade with the account. */
  deletedCharacters: OwnedCharacter[];
  /** The characters preserved under the sentinel. */
  reHomedCharacters: OwnedCharacter[];
  /** How many were preserved under the sentinel. */
  charactersReHomed: number;
}

/**
 * Re-home the cross-user characters and return what remains to be deleted.
 *
 * Runs inside the erasure transaction, and must: a caller that re-homed outside
 * it could commit an ownership change whose cascade then rolled back, leaving a
 * live character owned by the sentinel with no purge behind it.
 */
export async function reHomeCrossUserCharacters(
  tx: Prisma.TransactionClient,
  args: {
    userId: string;
    originalOwnerDiscordId: string | null;
    closedToNewUsers: boolean;
    sentinelId: string;
    ownedCharacters: OwnedCharacter[];
  }
): Promise<ReHomeResult> {
  const { userId, originalOwnerDiscordId, closedToNewUsers, sentinelId, ownedCharacters } = args;
  const ownedIds = ownedCharacters.map(character => character.id);
  if (ownedIds.length === 0) {
    return { deletedCharacters: ownedCharacters, reHomedCharacters: [], charactersReHomed: 0 };
  }

  const reHomeIds = await findCrossUserReachIds(tx, userId, ownedIds);
  if (reHomeIds.length === 0) {
    return { deletedCharacters: ownedCharacters, reHomedCharacters: [], charactersReHomed: 0 };
  }

  // Prisma client write (NOT raw SQL) so `@updatedAt` bumps: personalities is a
  // sync-tracked table and re-home is a SEMANTIC ownership change that MUST win
  // the dev<->prod last-write-wins sync (03-database § Sync-Tracked Tables). Raw
  // SQL skips the bump → a later sync could revert the re-home. (The retention
  // stamp columns use raw SQL for the OPPOSITE reason — to avoid falsely
  // winning LWW on a non-semantic write.)
  await tx.personality.updateMany({
    where: { id: { in: reHomeIds } },
    data: { ownerId: sentinelId, originalOwnerDiscordId, closedToNewUsers },
  });

  // Re-homing preserves every reach-holder's access: open public characters
  // stay open under retention (`closedToNewUsers: false`), while self-serve
  // deletes set `closedToNewUsers: true` so existing data-holders (memories,
  // history, facts) and co-owners keep access on public characters while new
  // users are excluded (`PersonalityLoader.buildAccessFilter` +
  // `canUserViewPersonality`). A private character with prior reach stays
  // inaccessible to non-owners, retaining it rather than deleting other users'
  // memories out from under them.
  const reHomeSet = new Set(reHomeIds);
  const reHomedCharacters = ownedCharacters.filter(character => reHomeSet.has(character.id));
  return {
    deletedCharacters: ownedCharacters.filter(character => !reHomeSet.has(character.id)),
    reHomedCharacters,
    charactersReHomed: reHomeIds.length,
  };
}
