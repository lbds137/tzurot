import { describe, it, expect } from 'vitest';
import { formatTurnModeLine } from './turnModeLine.js';

describe('formatTurnModeLine', () => {
  it('returns undefined when the entry carries no mode', () => {
    expect(formatTurnModeLine(undefined)).toBeUndefined();
  });

  it('renders all three fields in Yes/No words, in order', () => {
    expect(formatTurnModeLine({ usesPast: true, leavesTrace: false, knowsYou: true })).toBe(
      '**Uses the past:** Yes · **Leaves a trace:** No · **Knows the person:** Yes'
    );
  });

  it('renders the all-off mode with every field No', () => {
    expect(formatTurnModeLine({ usesPast: false, leavesTrace: false, knowsYou: false })).toBe(
      '**Uses the past:** No · **Leaves a trace:** No · **Knows the person:** No'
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

  it('uses no mode names', () => {
    const line = formatTurnModeLine({ usesPast: true, leavesTrace: true, knowsYou: true }) ?? '';
    expect(line).not.toMatch(/Fresh|Incognito/);
  });
});
