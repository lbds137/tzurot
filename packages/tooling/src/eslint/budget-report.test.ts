import { describe, it, expect, vi } from 'vitest';
import type { Rule } from 'eslint';
import { reportOverBudget, type BudgetReport } from './budget-report.js';

function makeContext(): { report: ReturnType<typeof vi.fn> } & Rule.RuleContext {
  const report = vi.fn();
  return { report } as unknown as { report: ReturnType<typeof vi.fn> } & Rule.RuleContext;
}

function entries(count: number): BudgetReport[] {
  return Array.from({ length: count }, (_, i) => ({
    node: { type: 'Literal', value: i } as unknown as Rule.Node,
    data: { text: `entry-${i}` },
  }));
}

describe('reportOverBudget', () => {
  it('stays silent when the count is under budget', () => {
    const context = makeContext();
    reportOverBudget(context, 'someMessage', 3, entries(2));
    expect(context.report).not.toHaveBeenCalled();
  });

  it('stays silent at exactly the budget', () => {
    const context = makeContext();
    reportOverBudget(context, 'someMessage', 3, entries(3));
    expect(context.report).not.toHaveBeenCalled();
  });

  it('reports every entry over budget, merging count and budget into its own data', () => {
    const context = makeContext();
    const reports = entries(4);
    reportOverBudget(context, 'someMessage', 3, reports);
    expect(context.report).toHaveBeenCalledTimes(4);
    reports.forEach((entry, i) => {
      expect(context.report).toHaveBeenNthCalledWith(i + 1, {
        node: entry.node,
        messageId: 'someMessage',
        data: { text: `entry-${i}`, count: '4', budget: '3' },
      });
    });
  });

  it('is silent for an empty list even at budget zero', () => {
    const context = makeContext();
    reportOverBudget(context, 'someMessage', 0, []);
    expect(context.report).not.toHaveBeenCalled();
  });
});
