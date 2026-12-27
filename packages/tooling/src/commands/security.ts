/**
 * Security commands: enumerate open GitHub Dependabot advisories with the
 * seven-way scope classification (`direct`, `direct-stale-lockfile`,
 * `transitive`, `direct+transitive`, `override-ceiling`, `legacy-manifest`,
 * `fixed-on-develop-pending-release`) that decides whether a Dependabot PR, a
 * normal bump, raising a `pnpm.overrides` ceiling, a legacy-manifest edit, a
 * manual `pnpm.overrides` bump, or only merging `develop` to `main` is needed.
 * Implementation in ../audits/advisories.ts.
 */

import type { CAC } from 'cac';

/** One lazy-import site so the module path literal exists exactly once. */
async function loadAdvisories(): Promise<typeof import('../audits/advisories.js')> {
  return import('../audits/advisories.js');
}

export function registerSecurityCommands(cli: CAC): void {
  cli
    .command(
      'security:advisories',
      'List open Dependabot advisories with fix versions + scope (direct / direct-stale-lockfile / transitive / direct+transitive / override-ceiling / legacy-manifest / fixed-on-develop-pending-release)'
    )
    .option('--json', 'Emit the advisory surface as JSON')
    .option(
      '--strict',
      'Exit nonzero when an actionable (fix-available, not fixed-on-develop-pending-release) high/critical advisory is open'
    )
    .example('ops security:advisories')
    .example('ops security:advisories --json')
    .example('ops security:advisories --strict')
    .action((options: { json?: boolean; strict?: boolean }) => {
      return loadAdvisories().then(({ runAdvisoriesCommand }) => {
        runAdvisoriesCommand({ json: options.json, strict: options.strict });
      });
    });
}
