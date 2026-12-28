---
id: TASK-1633
title: Exit code 4 for unmeasured file count (release:range)
status: Ruled Out
assignee: []
created_date: '2026-12-03T00:46:17Z'
updated_date: '2026-12-28T08:47:31Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1616000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: review round 5 finding 1 (low, design) on PR #2869. rangeCutSignal sets overFiles=false when changedFiles is undefined, so a range with low runtime and an unmeasurable diff exits 0 — a machine consumer cannot distinguish under-both-backstops from file-backstop-unmeasured. The docs state the exit-0 contract and the stderr SKIPPED warning covers human readers, so this is a known contract rather than a hidden one; but it is the one case where the exit code cannot be trusted.
What: give the unmeasured-diff-low-runtime case a distinct exit code (reviewer suggested 4 = file backstop unmeasured); update the canonical exit contract (rangeCutSignal JSDoc), the skill Close-the-train paragraph, and the OPS bullet; pin with tests (11 runtime-free PRs, unmeasured diff -> exit 4; runtime over threshold still -> 3).
Acceptance: release:range exits 4 when the diff is unmeasurable and runtime is under threshold; contract prose updated at the canonical site plus the two doc surfaces; tests pin both directions.
Promote when: a machine consumer actually needs to distinguish the unmeasured case, or the next release hits a hot unmeasured range.
Source: TASK-1411 PR #2869 residue (review rounds 3-5). Declined for the terminal batch: a behavior change, wrong place for a soft-cap-exceeded PR.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Ruled out: no machine consumer reads exit code 4 from release:range; the unmeasured diff check already prints a stderr warning, and the exit-0 contract is documented in rangeCutSignal, the release skill, and OPS_CLI_REFERENCE.md.
<!-- SECTION:NOTES:END -->
