import { describe, it, expect } from 'vitest';
import type { DiagnosticTokenBudget } from '@tzurot/common-types/types/diagnostic';
import { knownContextWindow } from './contextWindow.js';

function makeTokenBudget(contextWindowSize: unknown): DiagnosticTokenBudget {
  return {
    contextWindowSize: contextWindowSize as number,
    systemPromptTokens: 500,
    memoryTokensUsed: 1000,
    historyTokensUsed: 2000,
    memoriesDropped: 0,
    historyMessagesDropped: 0,
  };
}

describe('knownContextWindow', () => {
  it('returns the context window size when it is a positive finite number', () => {
    expect(knownContextWindow(makeTokenBudget(128000))).toBe(128000);
  });

  it.each([
    ['zero', 0],
    ['null (stored JSON)', null],
    ['undefined (missing in stored JSON)', undefined],
    ['negative', -1000],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('returns undefined for %s', (_label, value) => {
    expect(knownContextWindow(makeTokenBudget(value))).toBeUndefined();
  });
});
