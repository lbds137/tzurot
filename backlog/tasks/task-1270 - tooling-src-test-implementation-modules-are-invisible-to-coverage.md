---
id: TASK-1270
title: >-
  packages/tooling/src/test/ implementation modules are invisible to coverage
  (the '**/test/**' exclude)
status: Done
assignee: []
created_date: '2026-10-23T18:00:00Z'
updated_date: '2026-12-28T11:41:38Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1259000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the root vitest.config.ts coverage block excludes the `**/test/**` glob, and
packages/tooling keeps IMPLEMENTATION modules under src/test/ (mutation-check.ts,
mutation-gate.ts, audit-reporting.ts, audit-unified.ts, audit-utils.ts,
audit-version.ts, generate-schema.ts, test-tiers.ts, tier-report.ts — nine files at
filing). None of them appear in coverage reports or codecov, so the coverage ratchet
never measures them. Found 2026-10-23 when PR 2644's codecov/patch went red: its new
modules had followed the same convention (that PR moved them out to src/mutation/).

What: move the implementation modules to non-test directories (a mutation/ dir exists
since PR 2644; an audit/ dir fits the audit-* family), update every importer
(packages/tooling/src/commands/* and anything reading the dist), and confirm each
moved file appears in the tooling coverage output. Colocated tests move with their
modules. Do NOT touch the vitest exclude glob (test-only files must stay excluded).

Acceptance: no implementation .ts file (non *.test.ts) remains under
packages/tooling/src/test/; the tooling coverage report lists each moved module;
full tooling suite + quality green.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-13 (Tzurot B): the WHY is solved by 5d2a171ae (packages/tooling/vitest.config.ts filters **/test/** out of the per-package exclude); Codecov lists all ten src/test/ modules (70-100%). The acceptance criterion (move implementation modules out of src/test/) is not met; the task now stands only on naming/organisation merit.

Shipped in PR #3162 (c46629b1e): moved all 19 files out of packages/tooling/src/test/ into src/audits/, src/mutation/, and src/testing/, removed the **/test/** override from packages/tooling/vitest.config.ts, added colocated unit tests for audit-version/audit-reporting/audit-utils/baseline-io, and deduplicated two newly exposed CPD clones (baseline-io.ts + audit-reporting.ts helpers, CPD filtered lines 1667 -> 1641).
<!-- SECTION:NOTES:END -->
