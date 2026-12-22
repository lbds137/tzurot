import { describe, it, expect } from 'vitest';
import { resolveStoredTurnMode } from './storedTurnMode.js';
import { SQL_NULL, STORED_TURN_MODE_FIXTURES } from '../services/test/storedTurnModeFixtures.js';

describe('resolveStoredTurnMode', () => {
  it.each(STORED_TURN_MODE_FIXTURES)('$name', ({ metadata, resolved }) => {
    // A SQL NULL column reads back from the client as null.
    expect(resolveStoredTurnMode(metadata === SQL_NULL ? null : metadata)).toEqual(resolved);
  });

  it('reads an undefined turnMode value as an absent key', () => {
    expect(resolveStoredTurnMode({ turnMode: undefined })).toBeNull();
  });

  it('returns a fresh object on every call', () => {
    const metadata = { incognito: true };
    const first = resolveStoredTurnMode(metadata);

    expect(first).not.toBe(resolveStoredTurnMode(metadata));
    expect(first).toEqual(resolveStoredTurnMode(metadata));
  });
});
