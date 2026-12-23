import { describe, it, expect } from 'vitest';
import { exportedRowFilters } from './exportedRowFilters.js';

describe('exportedRowFilters', () => {
  it('returns the exact where objects for conversation history, memories and facts', () => {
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
  });

  it('scopes every section to the given persona ids and nothing else', () => {
    const filters = exportedRowFilters([]);

    expect(filters.conversationHistory).toEqual({ personaId: { in: [] }, deletedAt: null });
    expect(filters.memory).toEqual({ personaId: { in: [] }, visibility: { not: 'deleted' } });
    expect(filters.memoryFact).toEqual({
      personaId: { in: [] },
      visibility: { not: 'deleted' },
      forgotten: false,
    });
  });
});
