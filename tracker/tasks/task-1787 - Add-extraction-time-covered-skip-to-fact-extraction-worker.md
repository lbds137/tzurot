---
id: TASK-1787
title: Add extraction-time covered-skip to fact-extraction worker
status: Done
assignee:
  - tzurot
created_date: '2026-12-19T05:27:17Z'
updated_date: '2026-12-20T02:48:18Z'
labels:
  - area:ai-worker
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1750000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the worker has no covered-check at extraction time - an episode already cited by memory_facts gets re-extracted when a second overlapping window runs. Observed 12-18: stale WS6 window d0c186f4 (6 episodes) completed 21:13 EST and re-extracted 6 episodes the WS2 windows had already covered, writing two fact passes per episode (~15-18 rows each vs ~8-10 single-pass).
What: at job start (or per group), query cited source_memory_ids for the payload episodes and skip those groups; shrink the payload the way the busy-delay path already does (the remainingMemoryIds shape exists in factExtractionSetup).
Acceptance: a window whose episodes are all cited completes written=0 with no model call; an overlapping window writes only its uncited episodes. Unit + component test pinning the skip.

Rescoped 12-19 after the owner asked about idempotency. Read in code at develop; the duplicate rows were observed, and the live-path cases below are code reading, not observed:
- Fact ids hash the exact statement text (generateMemoryFactUuid). The model words a fact differently on each run, so a re-run gets new ids and writes new rows. The component test "re-running the same batch is idempotent" passes because its mocked model returns the same text twice.
- Job ids hash only channel + personality + FIRST episode. Two overlapping windows with different first episodes, or a live window and a backfill window (channel sentinel), do not dedup.
- This is not limited to manual re-runs. A job that stalls or is killed by a deploy after some facts are written is run again in full (maxStalledCount 1): only the provider-busy path shrinks the payload.
- The skip described above is not enough on its own. "Cited by a fact" misses episodes that yielded nothing (they are re-run and re-billed every time), and it treats a half-written group as done, which would lose the remaining facts.
- Same id scheme, opposite failure: if the trigger crashes between enqueue and list-clear, the next episode joins the list, the re-add is dropped as a duplicate job id, and the list is cleared. That extra episode is then in no job.

Wanted shape: a durable per-episode "extraction done" record, written in the same transaction as all of the group's facts, with zero-result recorded as done. The worker skips recorded episodes before the model call. A deliberate re-extraction is explicit and replaces the earlier pass instead of adding to it.

Until this ships: no backfill or re-run over episodes that may already be covered or queued.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Re-running a finished batch makes no model call and writes no rows, tested with a mocked model that rewords its facts on the second call (red on today's code)
- [x] #2 Two overlapping windows with different first episodes extract each episode once
- [x] #3 A job killed partway through writing a group and then re-run ends with one complete set of facts: no duplicates, none missing
- [x] #4 A zero-result episode is recorded as done and is not re-run by a later backfill; a failed model call, unparseable response or failed write is not recorded as done
- [x] #5 An episode that arrives between enqueue and list-clear is extracted exactly once
- [x] #6 The backfill tool uses the same record, so its "covered" answer and the worker's cannot disagree
- [x] #7 A read-only count of existing production duplicates from re-run extraction, beyond the 6 known episodes, is recorded here and handed to TASK-1788
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
AC #7 read-only prod count (2026-12-19, handed to TASK-1788): 33 episodes total cited by >1 distinct non-null extraction_job_id across 15 job-pair groups — 6 known (12-18/19 d0c186f4 WS6/WS2 collision, 4 job pairs) + 27 additional beyond the known 6 (11 from Dec 17-19 across 5 job pairs: 20e7f6c4+74fd339d [1], 74fd339d+84038154 [3], 48473204+f6f63675 [4], 1ca82b46+a9291c21 [2], 1ca82b46+e38f0f94 [1]; and 16 from Jul 13-16 backfill across 6 job pairs). Across all 33 episodes: earliest pass = 80 distinct rows; later/duplicate pass = 77 distinct rows, of which 7 are referenced by prev.superseded_by_id (must unwind superseded_by_id before deletion). Same-job unrevived multi-pass bursts (>120s gap, updated_at-created_at < 2s): 0.

Shipped in PR #2964 (merged to develop a4d300456): durable memories.facts_extracted_at column + backfill migration (20261219233518_add_memory_facts_extracted_at; release premigrate owed at next cut, NOT run on prod), full-list deterministic jobId + :reextract salt, atomic transactional group commit (factGroupCommit.ts) with forward-only supersession & self-supersession guard, atomic compare-and-trim Lua with TTL refresh (ExtractionTrigger.ts), and backfill-facts aligned to facts_extracted_at IS NULL with destructive prod confirmation on --include-covered. Four PASS-review lows carried in docs/local/next-pr-lows.md.
<!-- SECTION:NOTES:END -->
