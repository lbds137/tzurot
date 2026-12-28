/**
 * Test Commands
 *
 * Commands for auditing test coverage using ratchet systems.
 * These enforce that new code comes with appropriate tests.
 */

import type { CAC } from 'cac';

import { DEFAULT_BASE } from '../mutation/mutation-scoped-shared.js';
import { rawOptionValue } from '../utils/cli-args.js';

const UPDATE_OPTION_DESC = 'Update baseline with current gaps';
const STRICT_OPTION_DESC = 'Fail if ANY gap exists (not just new ones)';

/** Mutation-score ratchet commands (audit-class; see mutation-check.WHY.md). */
function registerMutationCommands(cli: CAC): void {
  cli
    .command('mutation:check', 'Fail if a mutation score fell below its baseline floor (CI gate)')
    .option('--baseline <path>', 'Path to baseline JSON', {
      default: '.github/baselines/mutation-baseline.json',
    })
    .option('--summary', 'Emit one JSONL summary line (aggregator contract)')
    .example('pnpm ops mutation:check')
    .action(async (options: { baseline: string; summary?: boolean }) => {
      const { runMutationCheck } = await import('../mutation/mutation-check.js');
      runMutationCheck(options);
    });

  cli
    .command(
      'mutation:gate',
      'Decide whether the diff can have moved any tracked mutation score (CI skip gate; fail-open)'
    )
    .option('--base <ref>', 'Git ref to diff against (merge-base semantics)', {
      default: 'origin/develop',
    })
    .example('pnpm ops mutation:gate')
    .action(async (options: { base: string }) => {
      const { runMutationGate } = await import('../mutation/mutation-gate.js');
      const base = rawOptionValue(process.argv, '--base') ?? options.base;
      runMutationGate({ base });
    });

  cli
    .command(
      'mutation:update-baseline',
      'Write current mutation scores to the baseline (run after intentional score changes)'
    )
    .option('--baseline <path>', 'Path to baseline JSON', {
      default: '.github/baselines/mutation-baseline.json',
    })
    .option('--dry-run', 'Show the diff without writing the file')
    .example('pnpm ops mutation:update-baseline --dry-run')
    .action(async (options: { baseline: string; dryRun?: boolean }) => {
      const { runMutationUpdateBaseline } = await import('../mutation/mutation-check.js');
      runMutationUpdateBaseline(options);
    });

  cli
    .command(
      'test:mutation-scoped',
      'Run Stryker scoped to the lines this branch adds or changes (local assertion-gap finder)'
    )
    .option('--base <ref>', 'Git ref to diff against (merge-base semantics)', {
      default: DEFAULT_BASE,
    })
    .option('--dry-run', 'Print the planned Stryker invocations without running them')
    .example('pnpm ops test:mutation-scoped')
    .example('pnpm ops test:mutation-scoped --base origin/main --dry-run')
    .action(async (options: { base: string; dryRun?: boolean }) => {
      const { runMutationScoped } = await import('../mutation/mutation-scoped.js');
      // Read --base from raw argv, not cac's parsed options: mri coerces a
      // digit-only ref (a SHA-like branch name) to a Number the same way it
      // mangles snowflakes, and the scoped diff would silently run against a
      // corrupted ref. Same reason gh:ci-gate reads --sha this way.
      const base = rawOptionValue(process.argv, '--base') ?? options.base;
      if (!runMutationScoped({ base, dryRun: options.dryRun })) {
        process.exitCode = 1;
      }
    });
}

export function registerTestCommands(cli: CAC): void {
  // Generate PGLite schema
  cli
    .command('test:generate-schema', 'Regenerate PGLite schema SQL from Prisma')
    .option('--output <path>', 'Output file path')
    .example('pnpm ops test:generate-schema')
    .action(async (options: { output?: string }) => {
      const { generateSchema } = await import('../testing/generate-schema.js');
      await generateSchema(options);
    });

  registerTestLaneCommand(cli);
  registerMutationCommands(cli);
  registerAuditAndTierCommands(cli);
}

/** Resolve or provision the checkout's test lane. */
function registerTestLaneCommand(cli: CAC): void {
  cli
    .command(
      'test:lane',
      'Show the resolved checkout test lane (Redis DB index + integration DB name) or provision its integration DB'
    )
    .option(
      '--provision',
      'Create the lane integration database in tzurot-postgres if absent and enable extensions'
    )
    .example('pnpm ops test:lane')
    .example('pnpm ops test:lane --provision')
    .action(async (options: { provision?: boolean }) => {
      const { runTestLane } = await import('../testing/test-lane.js');
      runTestLane({ provision: options.provision });
    });
}

function registerAuditAndTierCommands(cli: CAC): void {
  // Unified audit command (primary)
  cli
    .command('test:audit', 'Run unified test coverage audit')
    .option('--update', UPDATE_OPTION_DESC)
    .option('--strict', STRICT_OPTION_DESC)
    .option('--category <cat>', 'Only run: services, contracts')
    .option('--verbose', 'Show detailed output')
    .example('pnpm ops test:audit')
    .example('pnpm ops test:audit --category=services')
    .example('pnpm ops test:audit --update')
    .example('pnpm ops test:audit --strict')
    .action(
      async (options: {
        update?: boolean;
        strict?: boolean;
        category?: string;
        verbose?: boolean;
      }) => {
        const { auditUnified } = await import('../audits/audit-unified.js');

        // Validate category option
        const category = options.category as 'services' | 'contracts' | undefined;
        if (category && category !== 'services' && category !== 'contracts') {
          console.error(`❌ Invalid category: ${options.category}`);
          console.error('   Valid options: services, contracts');
          process.exitCode = 1;
          return;
        }

        const passed = await auditUnified({
          update: options.update,
          strict: options.strict,
          category,
          verbose: options.verbose,
        });
        if (!passed) {
          process.exitCode = 1;
        }
      }
    );

  // Tier distribution report (report-only — no gate)
  cli
    .command('test:tiers', 'Report the per-package test-tier distribution (report-only)')
    .option('--summary', 'Emit only the informational JSONL summary line')
    .example('pnpm ops test:tiers')
    .action(async (options: { summary?: boolean }) => {
      const { runTierReport } = await import('../testing/tier-report.js');
      await runTierReport({ summary: options.summary });
    });

  // Legacy command - contracts (deprecated)
  cli
    .command('test:audit-contracts', 'DEPRECATED: Use test:audit --category=contracts')
    .option('--update', UPDATE_OPTION_DESC)
    .option('--strict', STRICT_OPTION_DESC)
    .example('pnpm ops test:audit --category=contracts')
    .action(async (options: { update?: boolean; strict?: boolean }) => {
      console.warn('⚠️  DEPRECATED: Use "pnpm ops test:audit --category=contracts"\n');

      const { auditUnified } = await import('../audits/audit-unified.js');
      const passed = await auditUnified({
        update: options.update,
        strict: options.strict,
        category: 'contracts',
      });
      if (!passed) {
        process.exitCode = 1;
      }
    });

  // Legacy command - services (deprecated)
  cli
    .command('test:audit-services', 'DEPRECATED: Use test:audit --category=services')
    .option('--update', UPDATE_OPTION_DESC)
    .option('--strict', STRICT_OPTION_DESC)
    .example('pnpm ops test:audit --category=services')
    .action(async (options: { update?: boolean; strict?: boolean }) => {
      console.warn('⚠️  DEPRECATED: Use "pnpm ops test:audit --category=services"\n');

      const { auditUnified } = await import('../audits/audit-unified.js');
      const passed = await auditUnified({
        update: options.update,
        strict: options.strict,
        category: 'services',
      });
      if (!passed) {
        process.exitCode = 1;
      }
    });
}
