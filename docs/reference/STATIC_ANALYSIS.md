# Static Analysis Tools

## Overview

This document covers the static analysis tooling used in the tzurot monorepo. These tools help maintain code quality by detecting duplication, complexity issues, and type errors in test files.

## Tools

### jscpd - Copy-Paste Detection

Detects duplicated code across the monorepo. Encourages extracting shared logic to `packages/common-types`.

**Commands:**

```bash
pnpm cpd              # Run detection, output to console
pnpm cpd:report       # Generate HTML report in reports/jscpd/
```

**Configuration:** `.jscpd.json`

| Setting     | Value | Purpose                                     |
| ----------- | ----- | ------------------------------------------- |
| `threshold` | 5     | Allow up to 5% total duplication            |
| `minLines`  | 10    | Ignore duplicates shorter than 10 lines     |
| `minTokens` | 50    | Ignore duplicates with fewer than 50 tokens |

Tests are excluded because test boilerplate is often intentionally similar (setup patterns, mock configurations).

**Fixing violations:**

1. Run `pnpm cpd:report` to see detailed HTML report
2. Identify the duplicated code blocks
3. Extract to shared utility in `packages/common-types`
4. Import from the shared location

**Suppressing false positives:**

```typescript
/* jscpd:ignore-start */
// Intentionally duplicated code (explain why)
/* jscpd:ignore-end */
```

Only use suppression when:

- The duplication is intentional and documented
- Extracting would hurt readability more than help
- The code is genuinely different in purpose despite textual similarity

### eslint-plugin-sonarjs - Cognitive Complexity

Measures mental effort required to understand code. More nuanced than cyclomatic complexity because it penalizes nesting.

**Rules enabled:**

| Rule                              | Level | Threshold | Purpose                                 |
| --------------------------------- | ----- | --------- | --------------------------------------- |
| `sonarjs/cognitive-complexity`    | warn  | 15        | Max cognitive complexity per function   |
| `sonarjs/no-identical-functions`  | warn  | -         | Detect duplicate functions in same file |
| `sonarjs/no-duplicate-string`     | warn  | 3         | Detect magic strings (3+ occurrences)   |
| `sonarjs/no-collapsible-if`       | warn  | -         | Detect collapsible if statements        |
| `sonarjs/no-redundant-jump`       | warn  | -         | Detect unnecessary returns/continues    |
| `sonarjs/prefer-immediate-return` | warn  | -         | Prefer direct returns over temp vars    |

**Cognitive Complexity vs Cyclomatic Complexity:**

- **Cyclomatic complexity** counts decision points (branches)
- **Cognitive complexity** weights nesting depth and adds penalties for breaks in linear flow

Example where cognitive > cyclomatic:

```typescript
// Cyclomatic: 3 (three if statements)
// Cognitive: 6 (nested ifs get +2, +3 penalties)
function example(a: boolean, b: boolean, c: boolean): void {
  if (a) {
    if (b) {
      if (c) {
        doSomething();
      }
    }
  }
}
```

**Fixing cognitive complexity:**

1. Extract nested conditionals to helper functions
2. Use early returns to reduce nesting
3. Replace complex switch statements with lookup objects
4. Break large functions into smaller, focused functions

**Example refactor:**

```typescript
// Before (cognitive complexity: 12)
function processOrder(order: Order): Result {
  if (order.isValid) {
    if (order.hasItems) {
      if (order.isPaid) {
        // ... more nesting
      }
    }
  }
}

// After (cognitive complexity: 3)
function processOrder(order: Order): Result {
  if (!order.isValid) return { error: 'Invalid order' };
  if (!order.hasItems) return { error: 'No items' };
  if (!order.isPaid) return { error: 'Not paid' };

  return processValidOrder(order);
}
```

### dependency-cruiser — Architecture Enforcement

Validates dependency rules at the import graph level. Encodes the architectural boundaries from `01-architecture.md` as machine-enforceable rules.

**Commands:**

```bash
pnpm depcruise            # Check for violations (exits non-zero on any violation)
pnpm depcruise:graph      # Generate SVG dependency graph (requires graphviz)
```

**Configuration:** `.dependency-cruiser.cjs`

There is no baseline: depcruise is hard-blocking in `pnpm quality` and in the pre-push hook, and every violation must be fixed rather than recorded.

**Rules enforced:** the `forbidden` array in `.dependency-cruiser.cjs` is the authoritative list (bot-client isolation from Prisma / config-resolver / identity / conversation-history, no cross-service imports, no circular dependencies, and several import-direction rules). Read it there rather than duplicating it here — a copy in this document drifts silently.

**Fixing violations:**

1. Run `pnpm depcruise` to see current violations
2. Fix the import (move shared code to common-types, use API calls instead of direct imports)

**Adding new rules:**

Edit `.dependency-cruiser.cjs` → `forbidden` array. Rules use regex `from`/`to` pairs. Use `$1` backreferences for dynamic matching.

### knip — Dead Code Detection

Finds unused exports, files, dependencies, and types across the monorepo.

**Commands:**

```bash
pnpm knip               # Report all unused code
pnpm knip:fix           # Auto-remove unused exports (review diff carefully!)
```

**Configuration:** `knip.json`

**What it detects:**

- Unused exported functions, types, and constants
- Files not imported by any entry point
- Dependencies in `package.json` not used in code
- Unlisted dependencies (used but not in `package.json`)
- Unused enum members

**Important:** Library packages (common-types, embeddings, test-utils) have `includeEntryExports: true` so their public API exports are not flagged as unused.

**Fixing unused exports:**

1. Run `pnpm knip` to see the full report
2. Verify the export is truly unused (check tests, runtime usage)
3. Remove the export, or add to ignore if it's a false positive
4. `pnpm knip:fix` can auto-remove unused exports (review the diff before committing)

### Test File Type Checking

Tests are excluded from the main build (`tsconfig.json`) but type-checked separately.

**Why separate?**

- **Build performance**: Tests don't need to be in `dist/`
- **Type isolation**: Test globals (vitest) don't pollute production code
- **Error detection**: Catch type errors in tests that previously went unnoticed

**Commands:**

```bash
pnpm typecheck       # Type-check source files only
pnpm typecheck:spec  # Type-check source AND test files
```

**Configuration:**

Each package has `tsconfig.spec.json` that extends the main `tsconfig.json` but:

- Sets `noEmit: true` (no output)
- Removes the `exclude: ["**/*.test.ts"]` pattern
- Disables composite mode (not part of project references)

**Common test type errors:**

1. **Mock type mismatches**: Ensure mocks implement the full interface
2. **Missing assertions**: Use proper type assertions in test setup
3. **Stale type imports**: Update imports when source types change

## CI Integration

- **Pre-push hook**: `typecheck:spec`, `knip:dead`, `depcruise`, and the CPD ratchet (`pnpm ops cpd:check`, run on a fresh `pnpm cpd` scan) are blocking; the raw `cpd` summary is informational
- **CI pipeline**: only the raw `cpd` step carries `continue-on-error: true` — everything else in the lint job, including the CPD ratchet (`pnpm ops cpd:check`), `depcruise`, and `knip`, is blocking

## Quality Command

`pnpm quality` runs the full static gate. Its composition lives in the root `package.json` under `scripts.quality` — read it there; it is deliberately not enumerated in docs (a second list drifts, and `pnpm ops guard:gate-parity` already keeps the script in sync with the CI lint job).

Run this before submitting PRs to catch issues early.

## Thresholds and Rationale

| Tool                 | Threshold | Why This Value                                  |
| -------------------- | --------- | ----------------------------------------------- |
| jscpd threshold      | 5%        | Conservative; allows some duplication initially |
| Cognitive complexity | 15        | Matches cyclomatic limit; balances readability  |
| Duplicate strings    | 3         | Catches magic strings without over-triggering   |

Future work: Once violations are reduced, consider lowering CPD threshold to 2-3%.

## ESLint: lint-staged vs CI — same rules, three divergence axes

ESLint runs two ways, resolving the SAME root `eslint.config.js` (flat config
walks up), so rules are identical. The runs diverge on three deliberate axes:

| Axis     | lint-staged (husky pre-commit) | CI (`pnpm lint` → turbo per package) |
| -------- | ------------------------------ | ------------------------------------ |
| cwd      | repo root                      | each package dir                     |
| file set | staged files only              | all of `src/`                        |
| mutation | `--fix` (mutates + re-stages)  | check-only                           |

Consequences worth knowing before debugging a "passes here, fails there":

- **Native `eslint-suppressions.json` cannot be used** — its default location
  is the cwd, so a per-package file is read by CI but not by lint-staged.
  Fix the rule at the source (e.g. `assertFunctionNames` for custom assert
  helpers) instead of baselining.
- **`--fix` in lint-staged silently mutates code.** A destructive autofix gets
  committed sight-unseen — `vitest/valid-expect`'s autofix once wrote dozens
  of fake-timer deadlocks, and that rule is now deliberately disabled in the
  test-file block (see the comment in `eslint.config.js`).
- **`prettier --write` runs BEFORE eslint in lint-staged**, so the hook lints
  prettier-expanded code while a manual `pnpm quality` lints the compact
  as-written source. A function near a size limit can pass `quality` yet fail
  the hook once prettier wraps it. Benign — CI lints the committed form.
- Do not claim a "cwd config divergence" without proof:
  `eslint --print-config <file>` from each cwd is the 2-second check.
- Decision on record: CI stays per-package (`eslint src`, turbo-cached) rather
  than a single root `eslint .` — the caching is worth more than cwd
  uniformity. Never rely on cwd-relative eslint artifacts.

## Troubleshooting

### jscpd reports are too large

The `minLines` and `minTokens` settings filter out trivial duplicates. If you're still seeing too many results:

1. Check if the duplication is in test files (should be excluded)
2. Verify `.jscpd.json` ignore patterns are correct
3. Consider if the threshold is appropriate for the codebase maturity

### Cognitive complexity warnings on valid code

Some patterns (like command handlers with many cases) inherently have higher complexity. Options:

1. Refactor to lookup tables or strategy pattern
2. Disable the rule for specific files (not recommended)
3. Accept the warning if the code is genuinely the clearest approach

### Test typecheck finds many errors

This is expected on first run if tests were never type-checked. Prioritize:

1. Import errors (missing or wrong imports)
2. Mock type mismatches
3. Assertion type issues

Use `// @ts-expect-error` sparingly and only with comments explaining why.
