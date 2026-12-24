---
id: TASK-1946
title: Replies lose all long-term memories when the memory search passes 5 seconds
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T18:18:07Z'
updated_date: '2026-12-24T18:27:36Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1904000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: in prod the memory search sometimes runs past the 5,000 ms default Prisma transaction timeout. PgvectorMemoryAdapter.ts:138-148 catches the error and returns an empty list, so the character answers with no long-term memories and nobody is told. Counted 2026-12-24 in the ai-worker logs: 6 timeouts on 2026-12-21 to 2026-12-23 (measured 5.0 to 10.6 s). In the part of the logs read in full, 4 failures beside 158 rendered memory archives, about 2.5 percent. None yet on 3.2.0, which has had few replies.

What is known: every vector search goes through queryRawWithExactVectorSearch (packages/common-types/src/services/vectorSearch.ts), a two-statement transaction with no timeout of its own. Exact search measured about 95 ms for 22k rows on dev (TASK-1178). In prod the memories table is 305 MB, shared_buffers is 128 MB, and 15 percent of heap block reads since the last stats reset came from cache.

Likely cause, NOT confirmed: cold reads from disk. The other candidate is waiting for a pool connection or a lock (see TASK-956). Tell them apart first: log the search duration, and compare a cold and a warm EXPLAIN (ANALYZE, BUFFERS) in prod, read-only.

What: (1) give the vector search its own longer timeout and one retry, since the second read should be warm; (2) when it still fails, log a distinct message with the duration, so the rate can be counted; (3) if cold reads are confirmed, weigh more shared_buffers against dropping the 133 MB vector index the exact search does not use (TASK-1178). (3) is a spend and schema question for Lila.

Acceptance: a unit test covers the timeout and the single retry; one week of prod logs shows no reply generated without memories because of a timeout.
<!-- SECTION:DESCRIPTION:END -->
