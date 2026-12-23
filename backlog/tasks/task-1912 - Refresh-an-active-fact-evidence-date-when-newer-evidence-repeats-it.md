---
id: TASK-1912
title: Refresh an active fact evidence date when newer evidence repeats it
status: To Do
assignee: []
created_date: '2026-12-23T17:37:25Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1871000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when an episode repeats a fact that is already active, the upsert is a no-op, so valid_from keeps the older date. A later run over an episode dated between the two can then retire the fact, although newer evidence supports it. TASK-1910 made newest evidence win, but it compares the stored date, and it refreshes that date only when the repeated fact also retires another one. Found by reading writePreparedFact in factSupersessionWrite.ts; not reproduced. Probably rare, since the extraction prompt tells the model not to restate known facts.

What: decide whether a repeat should always move valid_from forward and add its episode to source_memory_ids. Two effects to weigh: the recency tiebreak in fact retrieval shifts, and a fact with a second source survives deletion of the first memory. The second is user-visible, so put it to Lila before building.

Acceptance: a PGLite test repeats an active fact from a December episode, then runs a September episode that contradicts it, and shows the outcome that was decided.
<!-- SECTION:DESCRIPTION:END -->
