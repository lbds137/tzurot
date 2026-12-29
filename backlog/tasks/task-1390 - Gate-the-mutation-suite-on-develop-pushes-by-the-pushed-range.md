---
id: TASK-1390
title: Gate the mutation suite on develop pushes by the pushed range
status: Merged
merged_into: TASK-1889
assignee: []
created_date: '2026-11-10T14:24:00Z'
updated_date: '2026-12-23T06:38:09Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1373000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the Mutation-surface gate step is skipped on develop and main (ci.yml:465), so every develop push runs 350-432 s of Stryker vs a 47 s job median on feature branches, even when no tracked package changed. mutation-gate accepts --base (packages/tooling/src/commands/test.ts:35).
What: on develop, run the gate with --base github.event.before; zero or missing before stays fail-open (runs).
Saving: ~300-385 s per develop push touching no tracked package (Fable perf review 2026-11-10, item P5). Complements TASK-674; partly subsumed by the board-commit skip-ci task.

Folded into TASK-1889 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1889 tracks it.
<!-- SECTION:DESCRIPTION:END -->
