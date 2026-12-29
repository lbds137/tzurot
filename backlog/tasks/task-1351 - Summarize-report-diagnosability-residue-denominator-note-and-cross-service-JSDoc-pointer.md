---
id: TASK-1351
title: >-
  Summarize report diagnosability residue - denominator note and cross-service
  JSDoc pointer
status: Merged
merged_into: TASK-1878
assignee: []
created_date: '2026-11-04T18:47:00Z'
updated_date: '2026-12-23T06:33:45Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1334000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
PR #2716 round-7 residue, filed at merge. (1) The failed/dead breakdown covers ALL rows for the personality while the status block failed/dead counts above it are in-window only - an operator diagnosing a stalled gate will try to match them and they will not agree; print the breakdown total beside the caption or add a window-only note. (2) The FAILED_BY_ERROR_CLASS_SQL JSDoc states ai-worker attempt rules from the tooling package without naming the source; add the pointer to writeArchiveSummaryFailure in services/ai-worker/src/services/archiveSummary/archiveSummaryStore.ts, the way ELIGIBLE_PREDICATE names its twin.

Folded into TASK-1878 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1878 tracks it.
<!-- SECTION:DESCRIPTION:END -->
