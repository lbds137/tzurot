---
id: TASK-51
title: Honest tooling coverage metric + close real-logic gaps
status: Done
assignee: []
created_date: '2026-06-22T00:00:00Z'
updated_date: '2026-12-14T05:58:33Z'
labels:
  - area:tooling
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 51000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Honest tooling coverage metric + close real-logic gaps

**Why:** `@tzurot/tooling` reports ~71.7% line coverage, but it's dragged down by ~16 commander-wrapper files at 0% (`src/commands/*.ts` + `deployment/`/`cache/`/`inspect/`/`xray/formatters/`) — the SAME paths `structure.test.ts` `EXCLUDE_PATTERNS` already exempts as "thin CLI wrappers." The real `dev/*` logic is well-covered (1096 tests). **Fix shape (two parts, one PR): (1) honest metric** — mirror the 5 structure-test wrapper-exemption paths into tooling's `coverage.exclude` so the number reflects testable logic, not glue (same "measure real debt" philosophy as the CPD post-filter); **(2) real gaps** — add error-path/branch tests for the genuine under-covered dev tools: `voice/audit-references.ts` (8%), `db/fix-migration-drift.ts` (16%), `memory/backfill-ltm.ts` (39%), `utils/env-runner.ts` (40%), `gh/github-api.ts` (44%), + the untested `connection-exhaustion`/`duplicate-exports`. User-chosen approach 2026-06-22 ("honest metric + real gaps"). **Promote when**: after the epic Cluster B/C sweep, before the dependency PRs (its own PR). Surfaced 2026-06-22 (user noticed tooling <80% during #1305).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner ruling 2026-10-12 (AskUserQuestion, backlog review Batch B owner calls): KEEP AS IS: the honest-metric + real-gaps approach (owner 2026-06-22) still stands; ready work at low priority.

Re-measured 2026-12-13 (Codecov, develop 117e6021a): tooling 88.63% (17459/19697), above the 80% floor. Part (1) premise gone: tooling has no structure.test.ts and command files now carry their own tests. Closed since filing: fix-migration-drift 78%, backfill-ltm 84%, env-runner 87%. connection-exhaustion: obsolete (no tracked file). Remaining: voice/audit-references.ts 7.8%, gh/github-api.ts 42%, dev/check-duplicate-exports.ts 53%.

CORRECTION (same session): part (1) premise HOLDS. The wrapper exemptions live in packages/common-types/src/structure.test.ts (tooling block ~155-165: commands, deployment, cache, inspect, xray/formatters); the earlier note grepped only packages/tooling. connection-exhaustion is not obsolete: no such module ever existed; the only *exhaustion* tooling module in June was cache/clear-credit-exhaustion.ts, which part (1) excludes (inference from the June tree). Both parts proceed as ruled.

Shipped in #2931 (003c773c5): behavioural tests for github-api, audit-references, check-duplicate-exports (lines 44/8/50% -> 100%). Part 1 (coverage exclude of the five wrapper paths) dropped per Lila 12-14: the paths hold 51 files, 37 tested, so excluding them would remove tested ops code from the coverage gate.
<!-- SECTION:NOTES:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-11-27T05:33:00Z

---

Owner ruling 2026-11-27 (pilot re-rate): size M to S - the pilot measured the remaining scope at S; the 2026-10-12 owner approach ruling stands.

---
<!-- COMMENTS:END -->
