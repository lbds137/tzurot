import { describe, it, expect } from 'vitest';
import { STRANGER_LABEL } from '@tzurot/common-types/types/memory-modes';
import { formatTurnModeLine, memoriesSkipped } from './turnModeLine.js';

describe('memoriesSkipped', () => {
  it('is true when the fresh flag is set, with no mode recorded', () => {
    expect(memoriesSkipped(true, undefined)).toBe(true);
  });

  it('is true for a Stranger turn even though the fresh flag is false', () => {
    // An anonymous summon skips retrieval but reports the fresh flag as false
    expect(memoriesSkipped(false, { usesPast: false, leavesTrace: false, knowsYou: false })).toBe(
      true
    );
  });

  it('is false for Off the record with the fresh flag false', () => {
    expect(memoriesSkipped(false, { usesPast: true, leavesTrace: false, knowsYou: true })).toBe(
      false
    );
  });

  it('is false with the fresh flag false and no mode recorded', () => {
    expect(memoriesSkipped(false, undefined)).toBe(false);
  });

  it.each([
    ['null', null],
    ['a string', 'yes'],
    ['a partial object with usesPast: false', { usesPast: false }],
  ])('agrees with formatTurnModeLine on malformed stored value (%s)', (_label, stored) => {
    expect(memoriesSkipped(false, stored)).toBe(false);
    expect(formatTurnModeLine(stored)).toBeUndefined();
  });
});

describe('formatTurnModeLine', () => {
  it('returns undefined when the entry carries no mode', () => {
    expect(formatTurnModeLine(undefined)).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['a string', 'yes'],
    ['a partial object', { usesPast: true }],
  ])('returns undefined when the stored value is %s', (_label, stored) => {
    expect(formatTurnModeLine(stored)).toBeUndefined();
  });

  it('renders all three fields in Yes/No words, in order', () => {
    expect(formatTurnModeLine({ usesPast: true, leavesTrace: false, knowsYou: true })).toBe(
      '**Mode:** Off the record\n**Uses the past:** Yes · **Leaves a trace:** No · **Knows the person:** Yes'
    );
  });

  it('renders the all-off mode as Stranger with every field No', () => {
    expect(formatTurnModeLine({ usesPast: false, leavesTrace: false, knowsYou: false })).toBe(
      '**Mode:** Stranger\n**Uses the past:** No · **Leaves a trace:** No · **Knows the person:** No'
    );
  });

  it.each([
    ['usesPast', { usesPast: true, leavesTrace: false, knowsYou: false }, '**Uses the past:** Yes'],
    [
      'leavesTrace',
      { usesPast: false, leavesTrace: true, knowsYou: false },
      '**Leaves a trace:** Yes',
    ],
    [
      'knowsYou',
      { usesPast: false, leavesTrace: false, knowsYou: true },
      '**Knows the person:** Yes',
    ],
  ])('flipping %s on moves only its own field to Yes', (_field, turnMode, expected) => {
    const line = formatTurnModeLine(turnMode) ?? '';
    expect(line).toContain(expected);
    expect(line.match(/Yes/g)?.length ?? 0).toBe(1);
  });

  it.each([
    ['Normal', { usesPast: true, leavesTrace: true, knowsYou: true }],
    ['Fresh', { usesPast: false, leavesTrace: true, knowsYou: true }],
    ['Incognito', { usesPast: false, leavesTrace: false, knowsYou: true }],
    ['Off the record', { usesPast: true, leavesTrace: false, knowsYou: true }],
    [STRANGER_LABEL, { usesPast: false, leavesTrace: false, knowsYou: false }],
  ])('names the %s mode on its own Mode line before the behaviours', (name, turnMode) => {
    const line = formatTurnModeLine(turnMode) ?? '';
    expect(line.split('\n')[0]).toBe(`**Mode:** ${name}`);
    expect(line.split('\n')[1]).toMatch(/^\*\*Uses the past:\*\*/);
  });

  it('gives an unnamed mix no Mode line', () => {
    expect(formatTurnModeLine({ usesPast: true, leavesTrace: false, knowsYou: false })).toBe(
      '**Uses the past:** Yes · **Leaves a trace:** No · **Knows the person:** No'
    );
  });
});
