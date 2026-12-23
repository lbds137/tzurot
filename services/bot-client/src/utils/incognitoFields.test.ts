import { describe, it, expect } from 'vitest';
import { incognitoFields, rowModeFields, summonRowMode } from './incognitoFields.js';
import { TURN_MODE_ALL_OFF, type TurnMode } from '@tzurot/common-types/types/schemas/message';
import { resolveStoredTurnMode } from '@tzurot/common-types/utils/storedTurnMode';

const SESSION_MODE = { usesPast: true, leavesTrace: false, knowsYou: true } satisfies TurnMode;
const NORMAL_MODE = { usesPast: true, leavesTrace: true, knowsYou: true } satisfies TurnMode;
const FRESH_MODE = { usesPast: false, leavesTrace: true, knowsYou: true } satisfies TurnMode;

describe('summonRowMode', () => {
  it('is all off for an anonymous summon, with or without a gateway mode', () => {
    expect(summonRowMode(true, NORMAL_MODE)).toEqual({ ...TURN_MODE_ALL_OFF });
    expect(summonRowMode(true, undefined)).toEqual({ ...TURN_MODE_ALL_OFF });
  });

  it('keeps the gateway mode, or its absence, for a personal summon', () => {
    expect(summonRowMode(false, FRESH_MODE)).toEqual(FRESH_MODE);
    expect(summonRowMode(false, undefined)).toBeUndefined();
  });
});

describe('rowModeFields', () => {
  it('omits turnMode when the context has none, and never invents a default', () => {
    expect(rowModeFields(undefined, undefined)).toEqual({});
    expect(rowModeFields(undefined, { incognitoModeActive: false })).toEqual({
      incognito: false,
    });
  });

  it('stores the context mode on the row', () => {
    expect(rowModeFields(NORMAL_MODE, undefined)).toEqual({ turnMode: NORMAL_MODE });
  });

  it('stores a fresh mode with no old marks', () => {
    expect(rowModeFields(FRESH_MODE, undefined)).toEqual({ turnMode: FRESH_MODE });
  });

  it('lets a no-trace mode outrank a not-incognito result, and keeps a true result’s kind', () => {
    expect(
      rowModeFields(SESSION_MODE, { incognitoModeActive: false, incognitoKind: 'summon' })
    ).toEqual({ incognito: true, incognitoKind: 'session', turnMode: SESSION_MODE });
    expect(
      rowModeFields(NORMAL_MODE, { incognitoModeActive: true, incognitoKind: 'summon' })
    ).toEqual({ incognito: true, incognitoKind: 'summon', turnMode: NORMAL_MODE });
  });

  it('marks the row no trace when the result says not incognito', () => {
    const row = rowModeFields(SESSION_MODE, { incognitoModeActive: false });

    expect(row.incognito).toBe(true);
    expect(row.incognitoKind).toBe('session');
    expect(resolveStoredTurnMode(row)?.leavesTrace).toBe(false);
  });

  it('writes no marks for a no-opinion result when the mode leaves a trace', () => {
    expect(rowModeFields(NORMAL_MODE, undefined)).toEqual({ turnMode: NORMAL_MODE });
  });

  it('marks a no-opinion result as session when the mode keeps the persona', () => {
    expect(rowModeFields(SESSION_MODE, undefined)).toEqual({
      incognito: true,
      incognitoKind: 'session',
      turnMode: SESSION_MODE,
    });
  });

  it('marks a no-opinion result as summon when the mode drops the persona', () => {
    expect(rowModeFields({ ...TURN_MODE_ALL_OFF }, undefined)).toEqual({
      incognito: true,
      incognitoKind: 'summon',
      turnMode: { ...TURN_MODE_ALL_OFF },
    });
  });

  it('fills a missing kind from a no-trace mode that knows the persona', () => {
    expect(rowModeFields(SESSION_MODE, { incognitoModeActive: true })).toEqual({
      incognito: true,
      incognitoKind: 'session',
      turnMode: SESSION_MODE,
    });
  });

  it('fills a missing kind from a no-trace mode that drops the persona', () => {
    expect(rowModeFields({ ...TURN_MODE_ALL_OFF }, { incognitoModeActive: true })).toEqual({
      incognito: true,
      incognitoKind: 'summon',
      turnMode: { ...TURN_MODE_ALL_OFF },
    });
  });

  it('keeps a reported kind over the one the mode implies', () => {
    expect(
      rowModeFields(
        { ...TURN_MODE_ALL_OFF },
        { incognitoModeActive: true, incognitoKind: 'session' }
      )
    ).toEqual({
      incognito: true,
      incognitoKind: 'session',
      turnMode: { ...TURN_MODE_ALL_OFF },
    });
  });

  it('adds no kind for an incognito result when the mode leaves a trace', () => {
    expect(rowModeFields(NORMAL_MODE, { incognitoModeActive: true })).toEqual({
      incognito: true,
      turnMode: NORMAL_MODE,
    });
  });
});

describe('incognitoFields', () => {
  it('is empty when the result reports no incognito state', () => {
    expect(incognitoFields(undefined)).toEqual({});
    expect(incognitoFields({})).toEqual({});
  });

  it('carries the kind beside incognito: true', () => {
    expect(incognitoFields({ incognitoModeActive: true, incognitoKind: 'session' })).toEqual({
      incognito: true,
      incognitoKind: 'session',
    });
  });

  it('omits the kind when not incognito or when none was reported', () => {
    expect(incognitoFields({ incognitoModeActive: false, incognitoKind: 'session' })).toEqual({
      incognito: false,
    });
    expect(incognitoFields({ incognitoModeActive: true })).toEqual({ incognito: true });
  });
});
