import { describe, it, expect } from 'vitest';
import { leavesTraceSql } from './storedTurnModeSql.js';

describe('leavesTraceSql', () => {
  it.each(['message_metadata', 'ch.message_metadata'] as const)(
    'states both halves over %s and binds no values',
    column => {
      const fragment = leavesTraceSql(column);
      const text = fragment.strings.join('?');

      expect(text).toContain(`(${column}->>'incognito') IS DISTINCT FROM 'true'`);
      expect(text).toContain(`${column}->'turnMode' IS NULL`);
      expect(text).toContain(`${column}->'turnMode'->'leavesTrace' = 'true'::jsonb`);
      expect(fragment.values).toEqual([]);
    }
  );
});
