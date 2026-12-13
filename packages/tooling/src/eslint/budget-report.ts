/**
 * Shared over-budget report for allowlist-budgeted ratchet rules.
 *
 * A ratchet rule counts its violations per file and compares the count with
 * that file's allowlist budget. At or under budget the file passes; over budget
 * every violation is reported, each carrying the file's count and budget.
 */
import type { Rule } from 'eslint';

/** One violation to report: the offending node plus the message data it contributes. */
export interface BudgetReport {
  node: Rule.Node;
  data: Record<string, string>;
}

/**
 * Reports every entry when the file is over its allowlist budget; silent at or under.
 * Adds `count` and `budget` to each entry's data.
 */
export function reportOverBudget(
  context: Rule.RuleContext,
  messageId: string,
  budget: number,
  reports: readonly BudgetReport[]
): void {
  if (reports.length <= budget) {
    return;
  }
  for (const { node, data } of reports) {
    context.report({
      node,
      messageId,
      data: {
        ...data,
        count: String(reports.length),
        budget: String(budget),
      },
    });
  }
}
