/**
 * Feedback CLI commands
 *
 * One-time cleanup and backfill tooling for owner-channel feedback posts.
 */

import type { CAC } from 'cac';
import type { Environment } from '../utils/env-runner.js';
import { UsageError } from '../utils/errors.js';

export function registerFeedbackCommands(cli: CAC): void {
  cli
    .command(
      'feedback:cleanup-posts',
      'Scan FEEDBACK_CHANNEL_ID, backfill owner_channel_message_id for live rows, and delete orphaned posts (dry-run by default)'
    )
    .option('--env <env>', 'Environment: local, dev, or prod', { default: 'dev' })
    .option(
      '--dry-run',
      'Preview counts and IDs without modifying DB or deleting messages (default)'
    )
    .option('--apply', 'Apply backfills to DB and delete orphaned Discord posts')
    .option('--force', 'Skip production confirmation prompt when applying')
    .action(
      async (options: {
        env?: Environment;
        dryRun?: boolean;
        apply?: boolean;
        force?: boolean;
      }) => {
        if (options.dryRun === true && options.apply === true) {
          throw new UsageError('Cannot pass both --dry-run and --apply');
        }
        const { runFeedbackPostsCleanup } = await import('../feedback/cleanup-posts.js');
        await runFeedbackPostsCleanup({
          env: options.env ?? 'dev',
          apply: options.apply === true,
          force: options.force === true,
        });
      }
    );
}
