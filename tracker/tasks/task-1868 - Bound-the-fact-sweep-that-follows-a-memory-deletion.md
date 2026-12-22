---
id: TASK-1868
title: Bound the fact sweep that follows a memory deletion
status: To Do
assignee: []
created_date: '2026-12-22T23:47:41Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1829000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: `propagateDeletionToFacts` (packages/conversation-history/src/memoryDeletionPropagation.ts) reads every deleted memory id on each run, so its cost grows with all deletions ever made, not with the ones just made. Measured 136 ms on dev on 2026-12-22, and it now also runs after a deleted character reply.

What: scope the sweep to the memories the caller just changed, and keep one unscoped run where a missed retirement can still be repaired. Check tracker doc-3 and archived task 340 first: id-scoped calls were considered there.

Acceptance:
- The deletion paths pass the changed memory ids; a test pins them.
- A fact missed by a failed scoped run is still retired by a later run, with a test.
- Before and after timings on dev are in the PR.
<!-- SECTION:DESCRIPTION:END -->
