import { describe, it, expect } from 'vitest';
import {
  leavesNoTrace,
  mayLeaveTrace,
  mayUsePast,
  resolveStoredTurnMode,
  sharedReplyTurnMode,
  stricterTurnMode,
} from './storedTurnMode.js';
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

describe('sharedReplyTurnMode', () => {
  const on = { usesPast: true, leavesTrace: true, knowsYou: true };
  const noPast = { usesPast: false, leavesTrace: true, knowsYou: true };
  const noTrace = { usesPast: true, leavesTrace: false, knowsYou: true };
  const unaware = { usesPast: true, leavesTrace: true, knowsYou: false };

  it('returns the own mode unchanged when there are no other people, undefined included', () => {
    expect(sharedReplyTurnMode(noPast, [])).toBe(noPast);
    expect(sharedReplyTurnMode(undefined, [])).toBeUndefined();
  });

  it('keeps usesPast and leavesTrace on only when every mode has them on, with each field judged separately', () => {
    expect(sharedReplyTurnMode(noPast, [noTrace])).toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: true,
    });
    expect(sharedReplyTurnMode(noTrace, [noPast])).toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: true,
    });
    expect(sharedReplyTurnMode(on, [noPast])).toEqual({
      usesPast: false,
      leavesTrace: true,
      knowsYou: true,
    });
    expect(sharedReplyTurnMode(on, [noTrace])).toEqual({
      usesPast: true,
      leavesTrace: false,
      knowsYou: true,
    });
    expect(sharedReplyTurnMode(on, [on])).toEqual(on);
  });

  it('takes knowsYou from the own mode and never merges it', () => {
    expect(sharedReplyTurnMode(unaware, [on])).toEqual({
      usesPast: true,
      leavesTrace: true,
      knowsYou: false,
    });
    expect(sharedReplyTurnMode(on, [unaware])).toEqual({
      usesPast: true,
      leavesTrace: true,
      knowsYou: true,
    });
  });

  it('fails closed on an unknown other mode, keeping the own knowsYou', () => {
    expect(sharedReplyTurnMode(on, [undefined])).toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: true,
    });
    expect(sharedReplyTurnMode(unaware, [undefined])).toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: false,
    });
  });

  it('fails closed on an unknown own mode, with knowsYou true', () => {
    expect(sharedReplyTurnMode(undefined, [on])).toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: true,
    });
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

describe('mayUsePast and mayLeaveTrace', () => {
  const ALL_ON = { usesPast: true, leavesTrace: true, knowsYou: true };
  const ALL_OFF = { usesPast: false, leavesTrace: false, knowsYou: false };

  it('answer true only when the field is on', () => {
    expect(mayUsePast({ usesPast: true, leavesTrace: false, knowsYou: false })).toBe(true);
    expect(mayLeaveTrace({ usesPast: false, leavesTrace: true, knowsYou: false })).toBe(true);
  });

  it('answer false when the field is off', () => {
    expect(mayUsePast(ALL_OFF)).toBe(false);
    expect(mayLeaveTrace(ALL_OFF)).toBe(false);
  });

  it('answer false for an absent mode', () => {
    expect(mayUsePast(undefined)).toBe(false);
    expect(mayLeaveTrace(undefined)).toBe(false);
  });

  it('ignore the other two fields', () => {
    expect(mayUsePast({ usesPast: true, leavesTrace: false, knowsYou: false })).toBe(true);
    expect(mayUsePast({ usesPast: false, leavesTrace: true, knowsYou: true })).toBe(false);
    expect(mayLeaveTrace({ usesPast: true, leavesTrace: true, knowsYou: false })).toBe(true);
    expect(mayLeaveTrace({ usesPast: true, leavesTrace: false, knowsYou: true })).toBe(false);
    expect(mayUsePast(ALL_ON)).toBe(true);
    expect(mayLeaveTrace(ALL_ON)).toBe(true);
  });
});
