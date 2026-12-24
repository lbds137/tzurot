---
id: TASK-1946
title: Replies lose all long-term memories when the memory search passes 5 seconds
status: Deferred
assignee: []
created_date: '2026-12-24T18:18:07Z'
updated_date: '2026-12-24T19:14:21Z'
labels:
  - area:ai-worker
  - size:M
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
Deferred trigger: after:2027-01-07 — read one week of prod ai-worker logs for "Failed to query memories"; if the release that carries PR 3083 is less than a week old by then, move the date.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Evidence, 2026-12-24.

- Confirmed: all 6 failures were refused at commit (P2028, operation commit, 5,009 to 10,578 ms), so the search had finished and its rows were thrown away. Not a wait for a pool connection: that error has an empty meta (probed). All 6 are the largest persona (23.9k memories) on the search across all characters.
- Supported, not proven: cold disk reads. Prod plans, read-only: 841 of 907 ms and 961 of 1,008 ms were disk reads on first runs of single-character searches; repeats took 29 and 37 ms. The all-character search took 212 to 287 ms with data mostly cached. No 5 to 10 s run was reproduced, and that persona may simply be the busiest.
- For part (3): the embedding column is stored out of line (attstorage e), so each candidate row costs extra page fetches: about 119k buffer accesses for one all-character search. Repeated runs still read about 10.5k blocks from outside shared_buffers. That search is a sequential scan and does not use the vector index, so dropping the index does not shrink it.
- Count acceptance on the adapter line "Failed to query memories": the shared helper also serves facts and /memory search, so its own error line over-counts replies without memories.

2026-12-24: shipped to develop in PR 3083 (15 s limit, one retry, a log line for searches of 1 s or more). Parked for the last acceptance clause, one week of prod logs after the release that carries it.

Review leftovers from PR 3083, for the next change to vectorSearch.ts:
- A second attempt can start while an expired first query still runs, if the limit is hit mid-query. Retry only when meta.operation is commit, or say in the comment that this is not verified.
- Worst case is now about 30 s. /memory search has no explicit client timeout, so the bot gives up at 20 s (GATEWAY_TIMEOUTS.WRITE, applied in transport.ts): the first attempt fits, a second one can outlast it. Searches that long also failed before.
- The test named "passes the search timeout on every attempt" checks only the first attempt.
- The MAX_ATTEMPTS comment states the cache effect as general; point it to the evidence above.
<!-- SECTION:NOTES:END -->
