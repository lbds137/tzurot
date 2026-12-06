/**
 * The per-package Stryker configs' entry into the resource-profile resolver.
 *
 * Each `packages/<pkg>/stryker.config.mjs` is plain Node ESM and cannot import
 * this package's `.js`-specifier TypeScript sources directly, so the configs
 * load this module through `tsx/esm/api`'s `tsImport`. `rootDir` is the repo
 * root derived from the config file's own location, never `process.cwd()`:
 * Stryker and turbo run package tasks with the package directory as cwd. The
 * .env layer is read through the same key-scoped reader as vitestProfile.ts,
 * so a `.env` RESOURCE_PROFILE applies to a Stryker run as it does to a vitest
 * run. The explicit `STRYKER_CONCURRENCY` env still wins over the table.
 */
import { liveMachineFacts } from './machineFacts.js';
import { formatProfileLine } from './profile.js';
import { resolveVitestResourceProfile, type VitestProfileInput } from './vitestProfile.js';

/** Stryker `concurrency` for the resolved profile (low 2, cloud 2, full 4; `STRYKER_CONCURRENCY` wins). */
export function resolveStrykerConcurrency(input: VitestProfileInput): number {
  return resolveVitestResourceProfile(input).knobs.strykerConcurrency;
}

/**
 * The live-machine entry the configs call: resolves against this process's
 * env and CPU/memory facts, logs one profile line through `log`, and returns
 * the concurrency. An invalid profile value throws (UsageError); it is not
 * caught here, so a bad `RESOURCE_PROFILE` fails the Stryker run loudly.
 */
export function liveStrykerConcurrency(
  rootDir: string,
  log: (line: string) => void = line => process.stderr.write(line + '\n')
): number {
  const resolved = resolveVitestResourceProfile({
    env: process.env,
    rootDir,
    ...liveMachineFacts(),
  });
  log(formatProfileLine(resolved));
  return resolved.knobs.strykerConcurrency;
}
