/**
 * Guard Commands
 *
 * Architecture and code quality guard checks.
 */

import type { CAC } from 'cac';

const SUMMARY_OPTION_DESC =
  'Output only the standardized JSONL audit-summary line (for the audit-aggregator)';
const BASELINE_OPTION = '--baseline <path>';
const BASELINE_OPTION_DESC = 'Path to baseline JSON';

export function registerGuardCommands(cli: CAC): void {
  cli
    .command('guard:boundaries', 'Check for architecture boundary violations')
    .option('--verbose', 'Show detailed output')
    .option('--summary', SUMMARY_OPTION_DESC)
    .example('ops guard:boundaries')
    .example('ops guard:boundaries --verbose')
    .example('ops guard:boundaries --summary')
    .action(async (options: { verbose?: boolean; summary?: boolean }) => {
      const { checkBoundaries } = await import('../dev/check-boundaries.js');
      await checkBoundaries(options);
    });

  cli
    .command(
      'guard:duplicate-exports',
      'Check for duplicate exported names across files within each package'
    )
    .option('--verbose', 'Show per-package scan details')
    .option('--package <name>', 'Check only a specific package (api-gateway, bot-client, etc.)')
    .example('ops guard:duplicate-exports')
    .example('ops guard:duplicate-exports --package api-gateway')
    .example('ops guard:duplicate-exports --verbose')
    .action(async (options: { verbose?: boolean; package?: string }) => {
      const { checkDuplicateExports } = await import('../dev/check-duplicate-exports.js');
      await checkDuplicateExports(options);
    });

  registerSyncGuards(cli);
  registerBuildAndLockfileGuards(cli);
  registerLocalSyncGuards(cli);

  cli
    .command(
      'guard:dockerfile-dist',
      'Check service Dockerfile runner stages copy every runtime workspace dep dist'
    )
    .option('--verbose', 'Show per-service results including skips')
    .example('ops guard:dockerfile-dist')
    .example('ops guard:dockerfile-dist --verbose')
    .action(async (options: { verbose?: boolean }) => {
      const { checkDockerfileDist } = await import('../dev/check-dockerfile-dist.js');
      await checkDockerfileDist(options);
    });

  cli
    .command(
      'guard:workflow-sync',
      'Fail when the claude workflow files differ from origin/main (develop-first changes to them silently disable claude-review)'
    )
    .option('--base <branch>', 'Override the merge-target used for the main-cut skip decision')
    .example('ops guard:workflow-sync')
    .example('ops guard:workflow-sync --base main')
    .action(async (options: { base?: string }) => {
      const { checkWorkflowSync } = await import('../dev/check-workflow-sync.js');
      checkWorkflowSync(options);
    });

  cli
    .command(
      'guard:proposal-links',
      'Check that every docs/proposals/backlog/*.md has at least one inbound link'
    )
    .option('--summary', SUMMARY_OPTION_DESC)
    .example('ops guard:proposal-links')
    .example('ops guard:proposal-links --summary')
    .action(async (options: { summary?: boolean }) => {
      const { checkProposalOrphans } = await import('../audits/check-proposal-orphans.js');
      await checkProposalOrphans(options);
    });

  cli
    .command(
      'guard:audit-tool-docs',
      'Check that every registered audit tool has a non-stub WHY.md'
    )
    .option('--summary', SUMMARY_OPTION_DESC)
    .example('ops guard:audit-tool-docs')
    .example('ops guard:audit-tool-docs --summary')
    .action(async (options: { summary?: boolean }) => {
      const { checkAuditToolDocs } = await import('../audits/check-audit-tool-docs.js');
      await checkAuditToolDocs(options);
    });

  cli
    .command(
      'guard:claude-content-refs',
      'Verify skill/rule pnpm-ops command references resolve + flag stale lastUpdated'
    )
    .option('--summary', SUMMARY_OPTION_DESC)
    .example('ops guard:claude-content-refs')
    .example('ops guard:claude-content-refs --summary')
    .action(async (options: { summary?: boolean }) => {
      const { checkClaudeContentRefs } = await import('../audits/check-claude-content-refs.js');
      await checkClaudeContentRefs(options);
    });

  registerOpenRouterRoutingGuard(cli);
  registerMetaGuards(cli);
  registerLinesCommands(cli);
  registerHealthCommand(cli);
}

/**
 * Audit-class liveness check over `OPENROUTER_ROUTING.PINNED_MODELS` against
 * OpenRouter's public `/api/v1/models/<id>/endpoints` listing.
 */
function registerOpenRouterRoutingGuard(cli: CAC): void {
  cli
    .command(
      'guard:openrouter-routing',
      'Verify pinned OpenRouter host allowlist slugs exist in OpenRouter live model endpoints'
    )
    .option('--summary', SUMMARY_OPTION_DESC)
    .example('ops guard:openrouter-routing')
    .example('ops guard:openrouter-routing --summary')
    .action(async (options: { summary?: boolean }) => {
      const { checkOpenRouterRouting } = await import('../audits/check-openrouter-routing.js');
      await checkOpenRouterRouting(options);
    });
}

/** Binary source sync-checks (no threshold / WHY.md / --summary). */
function registerSyncGuards(cli: CAC): void {
  cli
    .command(
      'guard:no-export-star',
      'Fail if any production source uses `export *` (re-masks knip)'
    )
    .example('ops guard:no-export-star')
    .action(async () => {
      const { checkNoExportStar } = await import('../dev/check-no-export-star.js');
      checkNoExportStar();
    });

  cli
    .command('guard:memory-content-writers', 'Fail on unallowlisted `memories.content` writers')
    .example('ops guard:memory-content-writers')
    .action(async () => {
      (await import('../dev/check-memory-content-writers.js')).checkMemoryContentWriters();
    });

  cli
    .command(
      'guard:prompt-tags',
      'Fail if a structural prompt tag is emitted but not classified (protected vs known-unprotected)'
    )
    .example('ops guard:prompt-tags')
    .action(async () => {
      const { checkPromptTags } = await import('../dev/check-prompt-tags.js');
      checkPromptTags();
    });

  cli
    .command(
      'guard:commands-doc',
      'Fail when docs/commands.md drifts from the bot-client command modules (rendered live on the website)'
    )
    .example('ops guard:commands-doc')
    .action(async () => {
      const { checkCommandsDoc } = await import('../dev/check-commands-doc.js');
      checkCommandsDoc();
    });

  cli
    .command(
      'guard:monitor-command',
      'Fail when the canonical CI-monitor command drifts between the hook, the rule, and the skill'
    )
    .example('ops guard:monitor-command')
    .action(async () => {
      const { checkMonitorCommand } = await import('../dev/check-monitor-command.js');
      checkMonitorCommand();
    });

  cli
    .command(
      'guard:commit-scope-sync',
      'Fail when the commit-scope prose in 05-tooling.md / the git-workflow skill drifts from allScopes'
    )
    .example('ops guard:commit-scope-sync')
    .action(async () => {
      const { checkCommitScopeSync } = await import('../dev/check-commit-scope-sync.js');
      checkCommitScopeSync();
    });

  cli
    .command(
      'guard:repo-settings',
      'Fail when deletion of a long-lived branch (main, develop) is reachable via GitHub settings, or when the main ruleset requires a status check with no job in origin/main ci.yml'
    )
    .option('--json', 'Emit the raw settings surface as JSON')
    .example('ops guard:repo-settings')
    .example('ops guard:repo-settings --json')
    .action(async (options: { json?: boolean }) => {
      const { checkRepoSettings } = await import('../dev/check-repo-settings.js');
      checkRepoSettings(options);
    });

  cli
    .command(
      'guard:hook-probes',
      'Fail when a hook script has no probe harness (or reason), or when any probe harness fails'
    )
    .example('ops guard:hook-probes')
    .action(async () => {
      const { checkHookProbes } = await import('../dev/check-hook-probes.js');
      await checkHookProbes();
    });

  cli
    .command(
      'guard:ops-doc',
      'Fail when a registered pnpm ops command has no row in docs/reference/tooling/OPS_CLI_REFERENCE.md'
    )
    .example('ops guard:ops-doc')
    .action(async () => {
      const { checkOpsDoc } = await import('../dev/check-ops-doc.js');
      checkOpsDoc();
    });
}

/**
 * Binary sync-checks over build scripts and the workspace lockfile.
 */
function registerBuildAndLockfileGuards(cli: CAC): void {
  cli
    .command(
      'guard:build-scripts',
      'Fail if a tsc-invoking build script does not clear dist + tsconfig.tsbuildinfo first (turbo cache poisoning)'
    )
    .example('ops guard:build-scripts')
    .action(async () => {
      const { checkBuildScripts } = await import('../dev/check-build-scripts.js');
      checkBuildScripts();
    });

  cli
    .command(
      'guard:lockfile-keys',
      'Fail if pnpm-lock.yaml contains duplicate mapping keys or YAML parse errors'
    )
    .example('ops guard:lockfile-keys')
    .action(async () => {
      const { checkLockfileKeys } = await import('../dev/check-lockfile-keys.js');
      checkLockfileKeys();
    });
}

/**
 * Binary sync-checks over machine-local files, run from `.husky/pre-push`
 * rather than CI because the file they read never reaches CI.
 */
function registerLocalSyncGuards(cli: CAC): void {
  cli
    .command(
      'guard:env-example',
      'Fail when .env and .env.example declare different active keys (key names only; skips without .env)'
    )
    .example('ops guard:env-example')
    .action(async () => {
      const { checkEnvExample } = await import('../dev/check-env-example.js');
      checkEnvExample();
    });
}

/**
 * Always-loaded context line ratchet (audit-class; see lines-check.WHY.md).
 * Lives with the guards because it gates the same always-loaded `.claude/`
 * surface family as guard:claude-content-refs.
 */
function registerLinesCommands(cli: CAC): void {
  cli
    .command(
      'lines:check',
      'Fail if an always-loaded context surface exceeded its line or byte budget (CI gate)'
    )
    .option(BASELINE_OPTION, BASELINE_OPTION_DESC, {
      default: '.github/baselines/lines-baseline.json',
    })
    .option('--summary', SUMMARY_OPTION_DESC)
    .option(
      '--breakdown',
      'Also rank every file in each surface worst-first by bytes (the trim order)'
    )
    .example('ops lines:check')
    .example('ops lines:check --summary')
    .example('ops lines:check --breakdown')
    .action(async (options: { baseline: string; summary?: boolean; breakdown?: boolean }) => {
      const { runLinesCheck } = await import('../audits/lines-check.js');
      runLinesCheck(options);
    });

  cli
    .command(
      'lines:update-baseline',
      'Write current surface line+byte counts to the baseline (run after intentional growth or a trim)'
    )
    .option(BASELINE_OPTION, BASELINE_OPTION_DESC, {
      default: '.github/baselines/lines-baseline.json',
    })
    .option('--dry-run', 'Show the diff without writing the file')
    .option(
      '--surface <name>',
      'Refresh only this surface (rules|current|skills); the others keep their recorded numbers'
    )
    .example('ops lines:update-baseline --dry-run')
    .example('ops lines:update-baseline --surface rules')
    .example('ops lines:update-baseline --surface skills')
    .action(async (options: { baseline: string; dryRun?: boolean; surface?: string }) => {
      const { runLinesUpdateBaseline } = await import('../audits/lines-check.js');
      runLinesUpdateBaseline(options);
    });
}

/**
 * Guards about the gate system itself: taxonomy single-sourcing and
 * local-vs-CI check parity.
 */
function registerMetaGuards(cli: CAC): void {
  cli
    .command(
      'guard:test-taxonomy',
      'Verify the test-tier taxonomy is single-sourced (TESTING.md) and linked from the rule + skill'
    )
    .example('ops guard:test-taxonomy')
    .action(async () => {
      const { checkTestTaxonomyCommand } = await import('../dev/check-test-taxonomy.js');
      await checkTestTaxonomyCommand();
    });

  cli
    .command(
      'guard:gate-parity',
      'Fail when the local pnpm-quality chain and the CI lint job drift (allowlisted asymmetries excepted)'
    )
    .example('ops guard:gate-parity')
    .action(async () => {
      const { checkGateParity } = await import('../dev/check-gate-parity.js');
      checkGateParity();
    });

  cli
    .command('guard:readme', 'Fail when README.md and related public docs drift from the repo')
    .example('ops guard:readme')
    .action(async () => {
      const { checkReadme } = await import('../dev/check-readme.js');
      checkReadme();
    });
}

/**
 * The Layer-5 audit aggregator — runs every summary-capable static audit
 * tool and prints one consolidated report (see audits/health.ts).
 */
function registerHealthCommand(cli: CAC): void {
  cli
    .command('health', 'Run all summary-capable audit tools and aggregate one health report')
    .option(
      '--report-file <path>',
      'Also write the Markdown report here, plus a JSON verdict sidecar at <path>.json'
    )
    .example('ops health')
    .example('ops health --report-file health-report.md')
    .action(async (options: { reportFile?: string }) => {
      const { runHealth } = await import('../audits/health.js');
      runHealth({ reportFile: options.reportFile });
    });

  cli
    .command(
      'health:post-webhook',
      'Post a one-message audit-health pointer (verdict, measured ref, links) to the Discord webhook'
    )
    .option(
      '--file <path>',
      'Markdown report whose <path>.json sidecar is read (default: health-report.md)'
    )
    .example('ops health:post-webhook')
    .example('ops health:post-webhook --file health-report.md')
    .action(async (options: { file?: string }) => {
      const { runHealthWebhookPost } = await import('../audits/health-webhook-post.js');
      await runHealthWebhookPost(options);
    });
}
