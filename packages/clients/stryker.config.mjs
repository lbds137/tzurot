/**
 * Stryker mutation-testing config — clients (suite-wide rollout of the
 * config-resolver pilot; see that package for the original rationale).
 *
 * Grades test EFFECTIVENESS, not coverage: each mutant (flipped conditional,
 * deleted statement, swapped operator) must be killed by a failing test, or it
 * "survives" and marks an assertion gap. Line coverage marks code as covered
 * when it merely RAN; a surviving mutant proves no test noticed the behavior
 * change — the deterministic answer to "are these tests a real net."
 *
 * The score is gated in CI by `pnpm ops mutation:check` (an audit-class tool
 * per docs/reference/audit-enforcement.md): CI runs this config to produce
 * the JSON report, then the checker compares the score against the baseline
 * in .github/baselines/mutation-baseline.json. Stryker itself stays
 * report-only (no `break` threshold) — the ratchet semantics, grace margin,
 * and config-drift detection live in the checker.
 *
 * Run from this package: `pnpm test:mutation`. The vitest runner resolves this
 * package's own vitest.config.ts by cwd, same as `pnpm test` does — and that
 * config merges the repo-root one. @stryker-mutator/vitest-runner forces one
 * vitest worker per test runner (per its 10.1.1 source, `vitest-test-runner.js`
 * `maxWorkers: 1`; not runtime-probed), so the root config's worker count does
 * not multiply here and Stryker's `concurrency` is the parallelism knob.
 */

import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';

const { liveStrykerConcurrency } = await tsImport(
  '../tooling/src/resource/strykerProfile.ts',
  import.meta.url
);

/** @type {import('@stryker-mutator/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  // pnpm's strict node_modules layout breaks Stryker's default
  // `@stryker-mutator/*` plugin glob (core can't see sibling plugins from its
  // own .pnpm nesting) — name the runner explicitly so it resolves as a bare
  // specifier from this package. The local ignorer plugin skips logger-call
  // statements (see its header for the rationale + measured noise numbers).
  plugins: ['@stryker-mutator/vitest-runner', './stryker-logger-ignorer.mjs'],
  ignorers: ['logger-calls'],
  mutate: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    // Pure re-export barrel — no behavior to mutate.
    '!src/index.ts',
    // Machine-generated clients: their correctness is the GENERATOR's
    // concern (and the contract tier covers the wire behavior). Mutating
    // output nobody hand-maintains only measures noise (727 no-coverage
    // mutants on the first report-only run).
    '!src/clients/_generated/**',
  ],
  reporters: ['clear-text', 'progress', 'html', 'json'],
  // Root /reports/ is gitignored; keep all analysis output in one place.
  htmlReporter: { fileName: '../../reports/mutation/clients/index.html' },
  jsonReporter: { fileName: '../../reports/mutation/clients/mutation.json' },
  // Advisory coloring for the clear-text/html reports only — no `break`
  // threshold in the pilot, so a low score reports rather than fails.
  thresholds: { high: 80, low: 60 },
  // Test-runner parallelism comes from the resource profile (contract:
  // docs/reference/tooling/resource-profiles.md; an explicit STRYKER_CONCURRENCY wins).
  concurrency: liveStrykerConcurrency(fileURLToPath(new URL('../..', import.meta.url))),
  tempDirName: '.stryker-tmp',
};
