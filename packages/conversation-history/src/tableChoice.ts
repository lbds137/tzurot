/**
 * What one table gives up in a deleted-reply plan, shared by the primary rules
 * (`deletedReplyMemories.ts`) and the sibling rules
 * (`siblingReplyMemories.ts`). Pinned in `tableChoice.test.ts`.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';

/** The tables a plan reads, so it can also run on a transaction client. */
export type PlanClient = Pick<PrismaClient, 'conversationHistory' | 'memory' | 'pendingMemory'>;

export interface DeletedReplyRow {
  id: string;
  content: string;
  channelId: string;
  personaId: string;
  personalityId: string;
  createdAt: Date;
}

/** What one table gives up, and why it holds anything back. */
export interface TableChoice {
  ids: string[];
  groupIds: string[];
  pinned: boolean;
  ambiguous: boolean;
}

export function nothing(held: Partial<TableChoice> = {}): TableChoice {
  return { ids: [], groupIds: [], pinned: false, ambiguous: false, ...held };
}

/** Rows the caller has established are the reply's: each is forgotten unless pinned. */
export function forgetUnlessLocked(rows: { id: string; isLocked: boolean }[]): TableChoice {
  return nothing({
    ids: rows.filter(row => !row.isLocked).map(row => row.id),
    pinned: rows.some(row => row.isLocked),
  });
}

/** Everything any of the choices takes, listed once, and every reason to hold back. */
export function mergeChoices(...choices: TableChoice[]): TableChoice {
  return {
    ids: [...new Set(choices.flatMap(choice => choice.ids))],
    groupIds: [...new Set(choices.flatMap(choice => choice.groupIds))],
    pinned: choices.some(choice => choice.pinned),
    ambiguous: choices.some(choice => choice.ambiguous),
  };
}
