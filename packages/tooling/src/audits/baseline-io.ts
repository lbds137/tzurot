/**
 * Shared baseline write helper for audit ratchet `*:update-baseline` commands.
 *
 * Kept separate from `baseline-meta.ts` so `baseline-meta.ts` remains free of
 * `node:fs` imports (tests like `audit-unified.test.ts` rely on that ordering
 * ahead of `vi.mock('node:fs', ...)`).
 */

import { writeFileSync } from 'node:fs';
import chalk from 'chalk';

export function writeBaselineFile(baselinePath: string, updated: unknown, dryRun?: boolean): void {
  if (dryRun === true) {
    console.log(chalk.dim('--dry-run: file not written.'));
    return;
  }

  writeFileSync(baselinePath, JSON.stringify(updated, null, 2) + '\n', 'utf-8');
  console.log(chalk.green(`✓ Baseline written to ${baselinePath}`));
}
