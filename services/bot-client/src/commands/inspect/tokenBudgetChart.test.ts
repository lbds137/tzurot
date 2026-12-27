import { describe, it, expect } from 'vitest';
import type { DiagnosticTokenBudget } from '@tzurot/common-types/types/diagnostic';
import { buildTokenBudgetChart } from './tokenBudgetChart.js';

function makeTokenBudget(overrides?: Partial<DiagnosticTokenBudget>): DiagnosticTokenBudget {
  return {
    contextWindowSize: 100000,
    systemPromptTokens: 4000,
    memoryTokensUsed: 1000,
    historyTokensUsed: 20000,
    memoriesDropped: 0,
    historyMessagesDropped: 0,
    ...overrides,
  };
}

describe('buildTokenBudgetChart', () => {
  it('renders bars, percentages, and a Free row when the window is known (legacy payload)', () => {
    const chart = buildTokenBudgetChart(makeTokenBudget(), 100000);
    expect(chart).toBe(
      [
        '```',
        'System  █░░░░░░░░░░░░░░   4%    4,000',
        'Memory  ░░░░░░░░░░░░░░░   1%    1,000',
        'History ███░░░░░░░░░░░░  20%   20,000',
        'Free    ███████████░░░░  75%   75,000',
        '```',
      ].join('\n')
    );
  });

  it('renders narrow label + right-aligned count rows with no bars, percentages, or Free when unknown (legacy payload)', () => {
    const chart = buildTokenBudgetChart(
      makeTokenBudget({ contextWindowSize: 0, factTokensUsed: 1000 }),
      undefined
    );
    expect(chart).toBe(
      [
        '```',
        'System     3,000',
        'Facts      1,000',
        'Memory     1,000',
        'History   20,000',
        '```',
      ].join('\n')
    );
    expect(chart).not.toContain('%');
    expect(chart).not.toContain('█');
    expect(chart).not.toContain('░');
    expect(chart).not.toContain('Free');
  });

  it('keeps the tier-restructured row order and arithmetic when the window is unknown', () => {
    const chart = buildTokenBudgetChart(
      makeTokenBudget({
        contextWindowSize: 0,
        systemPromptTokens: 4000,
        currentMessageTokens: 5000,
        factTokensUsed: 1000,
        memoryTokensUsed: 2000,
        historyTokensUsed: 92000,
      }),
      undefined
    );
    expect(chart).toBe(
      [
        '```',
        'System     4,000',
        'Message    2,000',
        'Facts      1,000',
        'Memory     2,000',
        'History   92,000',
        '```',
      ].join('\n')
    );
  });
});
