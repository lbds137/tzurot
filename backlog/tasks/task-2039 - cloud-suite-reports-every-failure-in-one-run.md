---
id: TASK-2039
title: >-
  Cloud suite reports every failure in one run
status: To Do
assignee: []
created_date: '2027-01-01T10:23:04Z'
updated_date: '2027-01-01T10:23:04Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1996000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-312 paid five red cloud runs (about 15 min each) to surface five findings because each tier stops at its first failure. Unit tier: turbo cancels in-flight sibling tasks at the first failure, printing a bare ELIFECYCLE with no failure output and no Failed listing, so each run reports only the earliest finding and later findings surface one run at a time. Quality tier: pnpm quality is a && chain that aborts at the first failing check (observed order: topology -> knip -> cpd -> duplicate-exports -> surface). File: requested by Deck on 2027-01-01 after the false-green audit; mechanisms recorded in docs/local/cloud-false-green-2027-01-01.md (lane B clone, gitignored).

What: unit tier runs every test task and reports every failure (turbo --continue or equivalent). Quality tier runs every check past the first failure while still exiting non-zero. Before writing acceptance, verify how --continue passes through the wrapper (root package.json test script is tsx packages/tooling/src/resource/exec.ts turbo run test) and whether in-flight siblings survive a sibling failure.

Acceptance: on a tree with two known unit failures and two known quality failures, ONE suite run lists all four with real failure output; suite.rc is rc=1; no bare-ELIFECYCLE-only sibling in the unit output; the quality section shows each failing check.
<!-- SECTION:DESCRIPTION:END -->
