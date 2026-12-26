/**
 * Unit tests for `groupObservedByDbRecord`.
 */

import { describe, it, expect } from 'vitest';
import { groupObservedByDbRecord, type SyncDbMessage } from './syncGroupObserved.js';

const dbMsg = (id: string, deletedAt: Date | null = null): SyncDbMessage => ({
  id,
  role: 'assistant',
  personaId: 'persona-1',
  content: 'hello',
  discordMessageId: ['100000000000000001'],
  deletedAt,
  createdAt: new Date('2026-06-01T00:00:00.000Z'),
});

describe('groupObservedByDbRecord', () => {
  it('groups observed chunks by live DB record id and skips unknown or soft-deleted rows', () => {
    const live = dbMsg('row-live');
    const deleted = dbMsg('row-deleted', new Date('2026-06-01T01:00:00.000Z'));
    const dbMessages = new Map<string, SyncDbMessage>([
      ['d1', live],
      ['d2', live],
      ['d3', deleted],
    ]);

    const observed = [
      { id: 'd1', content: 'chunk 1', createdAt: new Date('2026-06-01T00:00:00.000Z') },
      { id: 'd2', content: 'chunk 2', createdAt: new Date('2026-06-01T00:00:01.000Z') },
      { id: 'd3', content: 'deleted', createdAt: new Date('2026-06-01T00:00:02.000Z') },
      { id: 'd4', content: 'unmatched', createdAt: new Date('2026-06-01T00:00:03.000Z') },
    ];

    const grouped = groupObservedByDbRecord(observed, dbMessages);

    expect(grouped.size).toBe(1);
    expect(grouped.get('row-live')).toEqual({
      dbMsg: live,
      chunks: [observed[0], observed[1]],
    });
  });
});
