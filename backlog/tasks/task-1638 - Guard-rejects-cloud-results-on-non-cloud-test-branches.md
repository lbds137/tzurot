---
id: TASK-1638
title: 'Guard: reject cloud-results/** on non-cloud-test/* branches'
status: Done
assignee: []
created_date: '2026-12-03T17:37:42Z'
updated_date: '2026-12-27T15:14:01Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1619000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the suite flow keeps cloud-results/<run>/ on cloud-test/* branches (never PR'd); nothing mechanical rejects it elsewhere, so a regression that commits it to a feature branch would reach develop unnoticed (round-3 review finding on PR #2879). The sibling-ref report path itself pushes `cloud-results/<unit-name>/r<N>` sibling refs, so the guard's allowed set must be `cloud-test/*` AND `cloud-results/*` — as originally specified it would have blocked the delivery path it backs up (PR #2879 round 4). The CI-burn half is a live recurring cost, not a hypothesis: ci.yml triggers on every branch push, so each report push runs the full suite.
What: three pieces: (1) the pre-push/CI guard failing when a push's diff touches cloud-results/ on a ref outside cloud-test/* and cloud-results/*; (2) ci.yml branches-ignore for cloud-results/**; (3) a pre-push skip keyed on the pushed remote ref, the way cloud-test/* is skipped today.

Update 2026-12-03 (PR #2879 round 5): the report push now uses a `scratch/`-prefixed temp branch — the pre-push hook's sanctioned skip class (probe-verified: a scratch/ HEAD exits 0 at the skip branch, before any gate runs) — so the delivery path passes without this task. What remains live: the CI burn per report push (piece 2, branches-ignore — ci.yml triggers on every branch) and guard coverage for pushes that do not use the scratch/ naming (pieces 1 and 3).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3126 (4597594b9). Added pre-push + CI guard for cloud-results/**, ci.yml push exclusion for cloud-results/**, and scratch skip for cloud-results/*. Unfixed R2 lows logged on TASK-1776.
<!-- SECTION:NOTES:END -->
