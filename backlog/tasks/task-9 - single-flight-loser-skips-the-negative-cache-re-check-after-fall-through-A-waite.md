---
id: TASK-9
title: 'Vision single-flight loser: re-check negative cache after fall-through'
status: Merged
merged_into: TASK-1876
assignee: []
created_date: '2026-07-12 00:00'
updated_date: '2026-12-23T06:33:00Z'
labels:
  - 'area:ai-worker'
  - 'size:S'
  - 'state:ready'
dependencies: []
priority: low
ordinal: 9000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->

Surfaced 2026-07-12 — single-flight loser skips the negative-cache re-check after fall-through — A waiter that falls through (winner failed) proceeds straight into its own provider call even though the winner's failure was just written to the negative cache — re-running `checkNegativeCache` after a fallen-through `enterSingleFlight` would short-circuit doomed duplicates. Value is bounded: failure entries are per-MODEL (`vision:fail:{model}:…`), so only same-model losers would hit the winner's entry; different-model losers correctly retry on their own model. **Fix shape**: one re-check + early-return in `describeImage` after the fall-through branch. **Promote when**: next VisionProcessor touch, or if fan-out failure storms show in logs. Surfaced by #1603 round-2 review (non-blocking).

**Why:** Cheap short-circuit for the same-model failure case.

Folded into TASK-1876 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1876 tracks it.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:38
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. Premise still holds — `describeImage` in `visionDescribeGates.ts` calls `checkNegativeCache` before `enterSingleFlight`, but the fall-through branch (`flight.coalesced === null`) returns `{ kind: 'proceed', flight }` with no re-check. Cheap, bounded fix; real (if small) cost prevented (doomed duplicate provider calls). Evidence: `sed -n '240,330p' services/ai-worker/src/services/multimodal/visionDescribeGates.ts` → confirmed no re-check after fall-through.
---
<!-- COMMENTS:END -->
