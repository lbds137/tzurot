---
id: TASK-1861
title: Reroll paths delete pending memory rows after the memory update
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-22T17:50:11Z'
updated_date: '2026-12-23T14:35:23Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1822000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #3025 guards memory inserts with the pending row, which only closes the race when pending rows are deleted BEFORE memories are updated. Three reroll paths do it the other way round, so a retry already in flight can store the superseded reply as a memory.

Reordering is needed but not enough (code reading, not reproduced). The memory update filters on an id list fixed earlier, so a memory stored after that list was read stays live:

- commit (rerollCommit.ts): the ids come from planRerollMemoryRemoval, read before the transaction.
- abort (rerollAttempt.ts) and sweep (rerollJobResult.ts): the ids come from the job result. When storage failed at the end of the job, it names a pending row and no memory, and a later successful retry stores a memory nobody lists.

What: delete pending rows first on all three paths, then make the memory update cover a row inserted meanwhile. For commit, plan again inside the transaction, as deletePendingsAndReplan in forgetDeletedMessages.ts does; a pinned or ambiguous memory must still refuse and roll back. For abort and sweep, settle how to find the memory: its id is deterministic, so the worker could record the id it would write beside the pending id (chunked text has several). Until then the comment in PgvectorMemoryAdapter saying every user deletion path does this is true only for the clearing paths.

Acceptance: an order test per path, red when the two calls are swapped; and a PGLite test per path that stores the memory after the ids were read and shows it deleted.
<!-- SECTION:DESCRIPTION:END -->
