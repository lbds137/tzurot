---
id: TASK-1910
title: Older evidence must not supersede or revive over newer facts in extraction
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-23T16:58:17Z'
updated_date: '2026-12-23T17:05:39Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1869000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: fact extraction decides supersession without comparing evidence dates. FactExtractionService.prepareExtractedFact takes the model-named target and the 0.88 similarity match with no valid_from check, commitExtractionGroup marks the targets superseded with no date in its where clause, and buildFactUpsertSql revives a superseded row whenever the same statement is extracted again. So an episode from August, extracted today, can retire a fact learned in December, or bring back a statement that newer evidence replaced. Read in the code on 2026-12-23; not reproduced and not observed on a live row.

Why now: it blocks TASK-1901. Read-only prod count 2026-12-23: 640 of the 1,042 backfill windows since 2026-07-11 are older than at least one active fact of the same character and persona. Live extraction is mostly in order, but a delayed batch (busy cycles, two channels) can hit it too.

What: newest evidence wins. A fact may supersede only targets whose valid_from is not newer than its own. Decide what happens to an older fact that contradicts a newer one: writing it active leaves two contradicting facts, so the lean is to store it already superseded by the newer fact. A superseded row is revived only by evidence at least as new as the fact that replaced it. Locked, corrected and forgotten facts keep their protections. Enforce it in the commit SQL as well as in the caller.

Acceptance: component tests on PGLite show (1) an older episode does not retire a newer fact, by model index and by similarity; (2) re-extracting a replaced statement from an older episode leaves it superseded; (3) Seattle, Denver, Seattle in date order still ends with Seattle active; (4) each test goes red when its guard is removed.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Observed in prod, read-only counts 2026-12-23 (docs/local/task-1910-dates.ts, local only): 144 retired facts point at a replacement with older evidence, 128 of them retired in July 2026, the month of the bulk backfill, and 112 of those by more than a day. So this is no longer only a code reading. valid_from can be trusted: no active observed fact is dated later than its newest source memory (24,884 rows).
Chain shapes a guard must handle: 934 retired facts whose replacement is itself retired, 2 with no pointer that are not forgotten, 90 that point at themselves (the old path fixed in TASK-1787; also the count TASK-1788 asked for), and the 60 cycles counted under TASK-671.

More for the spec:
- Compare a revival against the end of the chain, not the next link. episodeSupersessionQuery.ts already walks it with cycle and depth guards.
- A forgotten fact must stay forgotten when an episode from before the forgetting says the same thing in new words.
- The known-facts list shows the model facts newer than the excerpts, and the prompt tells it to supersede on contradiction.
- Cover writeFactWithSupersessions, both ON CONFLICT branches and the forceReextract path. The PR needs a Mode contract table.
- Earlier rulings to amend in the same PR: the revival docstring in FactStore.ts and the supersede-on-write row in docs/proposals/backlog/memory-architecture.md.
- Repairing the 144 wrong retirements is separate and changes prod data: count again after the guard ships, then ask Lila.

DECISION (Lila, 2026-12-23, question tool): "Keep it as history (Recommended)". When an older chat gives a fact that disagrees with a newer one, the newer stays current, and the older is saved already marked as replaced by the newer. The character does not state it as current, and the old chat can be flagged as out of date when it comes up.

STATE 2026-12-23: built and committed as 312687ef0 on fix/newest-evidence-wins, in the worktree .claude/worktrees/agent-af82d711378964c19 (branch is in place, no transfer needed). Cloud run task1910-312687ef0d-20261223T174425Z. Next: record the green run, push, PR to develop, monitor, review, merge.
After the release: count the wrong retirements again (docs/local/task-1910-dates.ts), then ask Lila about the repair. That count will also show a few correct rows: a statement that stays history keeps its old date, and can retire an older conflict from newer evidence. TASK-1912 holds the known gap (a repeat does not refresh the date).
<!-- SECTION:NOTES:END -->
