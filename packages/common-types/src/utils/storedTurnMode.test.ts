import { describe, it, expect } from 'vitest';
import { leavesNoTrace, resolveStoredTurnMode, stricterTurnMode } from './storedTurnMode.js';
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

describe('stricterTurnMode', () => {
  const on = { usesPast: true, leavesTrace: true, knowsYou: true };
  const off = { usesPast: false, leavesTrace: false, knowsYou: false };
  const noPast = { usesPast: false, leavesTrace: true, knowsYou: true };
  const noTrace = { usesPast: true, leavesTrace: false, knowsYou: true };

  it('keeps every field off that either mode has off, in either order', () => {
    expect(stricterTurnMode(on, off)).toEqual(off);
    expect(stricterTurnMode(off, on)).toEqual(off);
    const both = { usesPast: false, leavesTrace: false, knowsYou: true };
    expect(stricterTurnMode(noPast, noTrace)).toEqual(both);
    expect(stricterTurnMode(noTrace, noPast)).toEqual(both);
  });
});

describe('leavesNoTrace', () => {
  it('is true only when the stored row has an opinion that leaves no trace', () => {
    expect(leavesNoTrace({ incognito: true })).toBe(true);
    expect(
      leavesNoTrace({ turnMode: { usesPast: true, leavesTrace: false, knowsYou: true } })
    ).toBe(true);
    expect(leavesNoTrace({ incognito: false })).toBe(false);
    expect(leavesNoTrace({})).toBe(false);
    expect(leavesNoTrace(null)).toBe(false);
  });
});
