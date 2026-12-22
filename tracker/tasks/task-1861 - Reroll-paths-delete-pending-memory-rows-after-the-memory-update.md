---
id: TASK-1861
title: Reroll paths delete pending memory rows after the memory update
status: To Do
assignee: []
created_date: '2026-12-22T17:50:11Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1822000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: #3025 guards memory inserts with the pending row, which only closes the race when pending rows are deleted BEFORE memories are updated. Three reroll paths do it the other way round, so a retry already in flight can store the superseded reply as a memory.

What: in rerollAttempt.ts, rerollCommit.ts and rerollJobResult.ts, move pendingMemory.deleteMany ahead of memory.updateMany. Until then the comment in PgvectorMemoryAdapter saying every user deletion path does this is true only for the clearing paths.

Acceptance: an order test per path, red when the two calls are swapped.
<!-- SECTION:DESCRIPTION:END -->
