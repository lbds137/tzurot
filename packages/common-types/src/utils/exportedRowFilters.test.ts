import { describe, it, expect } from 'vitest';
import { exportedRowFilters } from './exportedRowFilters.js';

describe('exportedRowFilters', () => {
  it('returns the exact where objects, scoped to the given persona ids and nothing else', () => {
    expect(exportedRowFilters(['persona-1', 'persona-2'])).toEqual({
      conversationHistory: {
        personaId: { in: ['persona-1', 'persona-2'] },
        deletedAt: null,
      },
      memory: {
        personaId: { in: ['persona-1', 'persona-2'] },
        visibility: { not: 'deleted' },
      },
      memoryFact: {
        personaId: { in: ['persona-1', 'persona-2'] },
        visibility: { not: 'deleted' },
        forgotten: false,
      },
    });

    const empty = exportedRowFilters([]);
    expect(empty.conversationHistory).toEqual({ personaId: { in: [] }, deletedAt: null });
    expect(empty.memory).toEqual({ personaId: { in: [] }, visibility: { not: 'deleted' } });
    expect(empty.memoryFact).toEqual({
      personaId: { in: [] },
      visibility: { not: 'deleted' },
      forgotten: false,
    });
  });
});
