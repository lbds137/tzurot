import type { Prisma } from '../services/prisma.js';

/**
 * The row filters that decide which persona-scoped rows an account export
 * holds: conversation history, memories and memory facts for the given
 * personas. Deleted conversation rows (`deletedAt`) and deleted memories or
 * facts (`visibility: 'deleted'`) are left out; superseded facts with normal
 * visibility stay in. A fact can be forgotten in two ways: the `forgotten`
 * flag, or `visibility: 'deleted'`. Both are left out, so a forgotten fact is
 * in no part of the export. A fact replaced by a newer one stays in, and its
 * `supersededById` can name a forgotten fact, which is not exported, so that
 * pointer dangles in the export. The
 * export assembler and the export smoke's group-by counts both read these
 * filters, so the smoke's expected counts and the export's contents come from
 * one definition.
 */
export function exportedRowFilters(personaIds: string[]): {
  conversationHistory: Prisma.ConversationHistoryWhereInput;
  memory: Prisma.MemoryWhereInput;
  memoryFact: Prisma.MemoryFactWhereInput;
} {
  const conversationHistory = {
    personaId: { in: personaIds },
    deletedAt: null,
  } satisfies Prisma.ConversationHistoryWhereInput;

  const memory = {
    personaId: { in: personaIds },
    visibility: { not: 'deleted' },
  } satisfies Prisma.MemoryWhereInput;

  const memoryFact = {
    personaId: { in: personaIds },
    visibility: { not: 'deleted' },
    forgotten: false,
  } satisfies Prisma.MemoryFactWhereInput;

  return { conversationHistory, memory, memoryFact };
}
