---
id: TASK-1788
title: Dedup duplicate fact rows from the 12-18 WS6/WS2 window collision
status: To Do
assignee: []
created_date: '2026-12-19T05:27:58Z'
updated_date: '2026-12-27T14:09:59Z'
labels:
  - area:db
  - size:S
  - state:owner
dependencies: []
priority: medium
ordinal: 1751000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: prod memory_facts carries two extraction passes for 6 episodes after the stale WS6 window d0c186f4 completed 21:13 EST 12-18 over already-cited episodes: d017883f (12 rows), d1f5de77 (15), a6cd4d4d (15), 9a6e4563 (17), 439d22de (17), 6677dcf2 (18) - single-pass baseline is ~8-10. Confirmed read-only (ws2-dupfacts-check probe, 12-19).
Owner question: authorize deleting the duplicate fact rows (keep the first pass per episode)?
Recommendation: yes - delete rows citing those 6 episodes whose created_at falls in the second pass, after showing her a dry-run count; needs her explicit word (wait-for-retention ruling).

Order (12-19): TASK-1787 ships first, so a later re-run cannot recreate these rows. Pick the duplicates by extraction job, not only by created_at: the second pass can also have superseded first-pass facts, so check that no superseded_by_id points at a row being deleted.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Handoff from TASK-1787 AC #7 (read-only prod count 2026-12-19 — NO deletion run; awaiting Lila's explicit yes after showing dry-run count): beyond the 6 known d0c186f4 episodes, 27 more episodes are cited by >1 extraction_job_id (33 total across 15 job pairs: 6 known + 11 from Dec 17-19 + 16 from Jul 13-16 backfill). Across all 33 episodes, later/duplicate passes total 77 distinct fact rows, and 7 of those 77 have active prev.superseded_by_id pointers that must be unwound before deletion. Same-job unrevived multi-pass bursts: 0.

PR #2964 review note (2026-12-19): when preparing TASK-1788's read-only dry-run count for Lila, also check count of any pre-existing prod rows with superseded_by_id = id (self-superseded from the old pre-PR-2964 similarity path).

Sequencing (Deck 2026-12-19): TASK-1787 (PR #2964) is only on develop — prod can still create new duplicates until the release carrying 1787 is live in prod, so the 33-episode / 77-row count can move. Keep TASK-1788 untouched until that release is live in prod; then re-run the read-only count (including any superseded_by_id = id self-superseded rows) and ask Lila directly via ask_question with: exact row count, what happens to each row, how it is backed up or undone, and recommendation.

Count 2026-12-23, read-only: 90 facts in prod point at themselves as their replacement, so they are retired with nothing in their place. Include them in the ask.

Recount 2026-12-24, read-only, four days after the fix (PR 2964) went live: still 33 episodes cited by more than one extraction job, newest 2026-12-19 05:28 UTC, 0 since the deploy; still 90 self-superseded facts, 0 new. The count is stable, so the ask to Lila can go out once the dry-run list and the undo plan are written.

Count 2026-12-27, read-only: still 33 episodes and 77 later-pass rows, 72 of them live, 0 protected. 0 of the 72 have a live first-pass fact at similarity 0.88 or more, 51 also cite other episodes and 8 also belong to a first pass of another episode. So the earlier recommendation to delete them is in doubt: they look like distinct facts, not copies. Check the similarity spread as a control in the next count before asking the owner. Self-superseded facts: 90, 51 with a close live fact and 39 without one.

Correction 2026-12-27: the 0 at similarity 0.88 does not show the rows are distinct facts. Extraction retires any same-pair fact at 0.88 or more when it writes (SIMILARITY_SUPERSESSION_THRESHOLD in FactExtractionService.ts), so a live pair that close is not expected either way. Whether they are copies stays open until the similarity spread below 0.88 is counted.
<!-- SECTION:NOTES:END -->
