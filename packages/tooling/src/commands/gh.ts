/**
 * GitHub Commands
 *
 * Reliable GitHub API wrappers that avoid the broken `gh pr edit` command.
 *
 * The `gh pr edit` command fails with:
 *   "Projects (classic) is being deprecated..."
 *
 * These commands use `gh api` directly which works reliably.
 */

import type { CAC } from 'cac';

import { parseIntFlag, rawOptionValue } from '../utils/cli-args.js';
import { UsageError } from '../utils/errors.js';

/**
 * Parse the `<number>` positional every gh command takes, throwing a
 * `UsageError` when it isn't a usable PR number.
 *
 * `parseInt('abc', 10)` is NaN, which would reach the GitHub API as a literal
 * `/pulls/NaN` path and fail with an opaque 404 rather than a usage error.
 *
 * An ABSENT value throws here rather than being passed through: `parseIntFlag`
 * treats `undefined` as "flag omitted, use the default" and returns silently,
 * which is right for an optional flag and wrong for a required positional. cac
 * enforces the positional before the action runs, so that branch is
 * belt-and-braces; it exists so a missing number can never be read as a
 * successful parse.
 */
function parsePrNumber(raw: string | undefined): number {
  // `parseIntFlag` throws on a present-but-invalid value and returns undefined
  // only for an absent one, so the single guard below covers the absent case.
  const parsed = parseIntFlag(raw, '<number>', { min: 1 });
  if (parsed === undefined) {
    throw new UsageError('<number> is required');
  }
  return parsed;
}

function registerPrInfoCommands(cli: CAC): void {
  cli
    .command('gh:pr-info <number>', 'Get PR title, body, and state')
    .example('ops gh:pr-info 478')
    .action(async (number: string) => {
      const { getPrInfo } = await import('../gh/github-api.js');
      const prNumber = parsePrNumber(number);
      const pr = getPrInfo(prNumber);
      console.log(`# PR #${pr.number}: ${pr.title}\n`);
      console.log(`State: ${pr.state}`);
      console.log(`URL: ${pr.html_url}\n`);
      console.log('## Body\n');
      console.log(pr.body || '(no body)');
    });

  cli
    .command('gh:pr-reviews <number>', 'Get all reviews on a PR')
    .example('ops gh:pr-reviews 478')
    .action(async (number: string) => {
      const { getPrReviews, formatReviews } = await import('../gh/github-api.js');
      const prNumber = parsePrNumber(number);
      const reviews = getPrReviews(prNumber);
      console.log(`# Reviews for PR #${prNumber}\n`);
      console.log(formatReviews(reviews));
    });

  cli
    .command(
      'gh:pr-comments <number>',
      'Get all comments on a PR (both line-level and conversation)'
    )
    .example('ops gh:pr-comments 478')
    .action(async (number: string) => {
      const { getPrAllComments, formatComments } = await import('../gh/github-api.js');
      const prNumber = parsePrNumber(number);
      const comments = getPrAllComments(prNumber);

      console.log(`# Comments for PR #${prNumber}\n`);

      if (comments.conversation.length > 0) {
        console.log('## Conversation Comments\n');
        console.log(formatComments(comments.conversation));
      }

      if (comments.line.length > 0) {
        if (comments.conversation.length > 0) {
          console.log('\n---\n');
        }
        console.log('## Line Comments\n');
        console.log(formatComments(comments.line));
      }

      if (comments.conversation.length === 0 && comments.line.length === 0) {
        console.log('No comments found.');
      }
    });

  cli
    .command('gh:pr-conversation <number>', 'Get conversation-level comments on a PR')
    .example('ops gh:pr-conversation 478')
    .action(async (number: string) => {
      const { getPrIssueComments, formatComments } = await import('../gh/github-api.js');
      const prNumber = parsePrNumber(number);
      const comments = getPrIssueComments(prNumber);
      console.log(`# Conversation for PR #${prNumber}\n`);
      console.log(formatComments(comments));
    });
}

function registerPrEditCommand(cli: CAC): void {
  cli
    .command('gh:pr-edit <number>', 'Edit PR title and/or body (avoids gh pr edit bug)')
    .option('--title <title>', 'New PR title')
    .option('--body <body>', 'New PR body')
    .option('--body-file <file>', 'Read PR body from file')
    .example('ops gh:pr-edit 478 --title "New title"')
    .example('ops gh:pr-edit 478 --body-file pr-body.md')
    .action(
      async (number: string, options: { title?: string; body?: string; bodyFile?: string }) => {
        const { editPr } = await import('../gh/github-api.js');
        const prNumber = parsePrNumber(number);

        let body = options.body;
        if (options.bodyFile) {
          const { readFileSync } = await import('node:fs');
          body = readFileSync(options.bodyFile, 'utf-8');
        }

        if (!options.title && !body) {
          throw new UsageError('Must provide --title, --body, or --body-file');
        }

        const updates: { title?: string; body?: string } = {};
        if (options.title) updates.title = options.title;
        if (body) updates.body = body;

        const pr = editPr(prNumber, updates);
        console.log(`✅ Updated PR #${pr.number}`);
        console.log(`   Title: ${pr.title}`);
        console.log(`   URL: ${pr.html_url}`);
      }
    );
}

function registerPrAllCommand(cli: CAC): void {
  cli
    .command('gh:pr-all <number>', 'Get all PR info: reviews, comments, and conversation')
    .example('ops gh:pr-all 478')
    .action(async (number: string) => {
      const {
        getPrInfo,
        getPrReviews,
        getPrLineComments,
        getPrIssueComments,
        formatReviews,
        formatComments,
      } = await import('../gh/github-api.js');
      const prNumber = parsePrNumber(number);

      const pr = getPrInfo(prNumber);
      const reviews = getPrReviews(prNumber);
      const lineComments = getPrLineComments(prNumber);
      const conversation = getPrIssueComments(prNumber);

      console.log(`# PR #${pr.number}: ${pr.title}\n`);
      console.log(`State: ${pr.state}`);
      console.log(`URL: ${pr.html_url}\n`);
      console.log('---\n');
      console.log('## Body\n');
      console.log(pr.body || '(no body)');
      console.log('\n---\n');
      console.log('## Reviews\n');
      console.log(formatReviews(reviews));
      console.log('\n---\n');
      console.log('## Line Comments\n');
      console.log(formatComments(lineComments));
      console.log('\n---\n');
      console.log('## Conversation\n');
      console.log(formatComments(conversation));
    });
}

/**
 * The wait half of PR monitoring. Long-running by design — it is what a
 * `Monitor` is armed with, not something to run interactively.
 */
function registerCiGateCommand(cli: CAC): void {
  cli
    .command(
      'gh:ci-gate <number>',
      'Wait for CI on a pushed SHA, then report the check state (arm this in a Monitor)'
    )
    .option(
      '--sha <sha>',
      'Optional; defaults to the PR head. The FULL 40-character SHA just pushed (git rev-parse HEAD)'
    )
    .example('ops gh:ci-gate 1991')
    .example('ops gh:ci-gate 1991 --sha $(git rev-parse HEAD)')
    .action(async (number: string) => {
      const { runCiGate } = await import('../gh/ci-gate.js');
      // Read --sha from raw argv, not cac's parsed options: mri coerces a
      // digit-only value to a Number before any type declaration applies, and
      // an all-decimal SHA (rare, not impossible) would arrive as a number.
      // Same reason the snowflake flags use this helper.
      const sha = rawOptionValue(process.argv, '--sha');
      // Same validator as every other gh:* command — it enforces `min: 1`,
      // which the gate's own shape check would have accepted as "0".
      await runCiGate(parsePrNumber(number), { sha });
    });
}

function registerRunsForShaCommand(cli: CAC): void {
  cli
    .command(
      'gh:runs-for-sha',
      'Run list for a commit, with the evidence behind an empty result (never bare absence)'
    )
    .option('--sha <sha>', 'Optional; defaults to HEAD. The FULL 40-character SHA')
    .option(
      '--branch <name>',
      'Optional; defaults to the current branch (cross-check when head_sha is empty)'
    )
    .example('ops gh:runs-for-sha')
    .example('ops gh:runs-for-sha --sha $(git rev-parse origin/develop) --branch develop')
    .action(async () => {
      const { runRunsForSha } = await import('../gh/runsForSha.js');
      // Raw argv for the same reason as --sha on gh:ci-gate: cac coerces an
      // all-digit value (a branch named `2024`, a SHA of only digits) to a Number.
      runRunsForSha({
        sha: rawOptionValue(process.argv, '--sha'),
        branch: rawOptionValue(process.argv, '--branch'),
      });
    });
}

export function registerGhCommands(cli: CAC): void {
  registerPrInfoCommands(cli);
  registerPrEditCommand(cli);
  registerPrAllCommand(cli);
  registerCiGateCommand(cli);
  registerRunsForShaCommand(cli);
}
