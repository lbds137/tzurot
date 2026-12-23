---
id: TASK-1901
title: >-
  Backfill facts for older episodes that never had them extracted (about 5,250
  since July, 8,494 in all)
status: To Do
assignee: []
created_date: '2026-12-23T10:46:11Z'
updated_date: '2026-12-23T10:49:31Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1860000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: facts are what a character looks up about a person. Read-only prod count 2026-12-23: 8,494 live episodes have no extraction stamp (1,680 windows of the backfill command, 205 characters). About 5,250 of them date from 2026-07-01 to 2026-12-12, when 24 to 57 percent of each month was left uncovered. October 2025 to June 2026 runs 7 to 16 percent. Episodes since 2026-12-18 are healthy (TASK-1779). Counts: docs/local/task-1779-coverage.ts, local only.

First step: of the 8,494, separate episodes skipped on purpose (too short, opted out, older than the feature) from episodes that failed.

Cause of the July to December gap: not established. Candidates: the 10-fact schema cap that dropped whole responses (fixed by TASK-1781 on 2026-12-17), and groups that never reach the 6-episode threshold. Split the count by those two before running anything.

What: measure tokens per window from the 84 groups completed since 2026-12-18, state the total as a share of one z.ai plan week, then run pnpm ops memory:backfill-facts in prod with a small --limit first. Decide TASK-1788 (duplicate fact rows) first or confirm the covered-skip from TASK-1787 is live in prod, so a run cannot add duplicates. doc-40 is the July design of the command.

Once the cause and the cost are recorded here, switch this to state:owner and ask Lila whether the bot may run the backfill in prod. Current lean: yes, in small batches, because the memories are already stored and this only makes them findable as facts.

Acceptance: the cause split and the plan cost are recorded here; after an approved run, the uncovered count is only groups under the threshold.
<!-- SECTION:DESCRIPTION:END -->
