---
id: TASK-2030
title: >-
  Durable minimatch floor override and secretlint preset cleanup
status: To Do
assignee:
  - tzurot
created_date: '2026-12-31T18:16:04Z'
updated_date: '2026-12-31T18:16:04Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1987000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two lows from the #3202 review (minimatch alert-#224 fix, merged 2d0e3f3e).

(a) Durability: nothing prevents a future `pnpm install`/update from resolving a `^11.0.5`-declaring parent to an in-range vulnerable minimatch (11.0.10–11.0.24) again. The existing override `minimatch@>=7.0.0 <11.0.10: '>=11.0.10 <12.0.0'` (root package.json) does not cover `^11.0.5` parents. OPEN MECHANISM QUESTION, probe first: during the #3202 work a range-keyed override was tried and did NOT intercept eslint's `^11.0.5` (key `minimatch@<11.0.25`); the recorded explanation ("range keys match the parent's DECLARED range") is an INFERENCE from that one failure, not a verified rule. First step: in a scratch clone, probe pnpm 10.30.3's actual match semantics — key `minimatch@>=11.0.0 <12.0.0: '>=11.0.25 <12.0.0'` vs key `minimatch@>=7.0.0 <11.0.25: ...` with a `^11.0.5` parent — then land whichever key actually intercepts, or record why none does (in which case the disposition is a periodic `pnpm ls minimatch` check riding Dependabot's own re-scan).

(b) Cleanup: `@secretlint/secretlint-rule-preset-recommend` (still at 13.1.0 in the tree) is now deprecated upstream — "Built into secretlint v14 and later"; the repo already uses `@secretlint/*@14.1.0`, so the preset package should be removable from the lint config + deps.

Acceptance: for (a) — either a landed override with a scratch-clone probe showing a `^11.0.5` parent forced to >=11.0.25, or the recorded negative with the watch disposition; for (b) — secretlint runs green without the preset package. Reference: #3202 review findings 2 and 3.
<!-- SECTION:DESCRIPTION:END -->
