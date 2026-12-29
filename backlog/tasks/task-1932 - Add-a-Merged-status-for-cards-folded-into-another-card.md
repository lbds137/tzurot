---
id: TASK-1932
title: Add a Merged status for cards folded into another card
status: Done
assignee: []
created_date: '2026-12-24T02:26:07Z'
updated_date: '2026-12-29T00:58:09Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1891000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a card folded into another one is closed as Ruled Out today, which reads as if the work will not happen. The owner chose a Merged status for every backlog on 2026-12-20, as recorded in Deck Platform TASK-1012 (relayed, not checked here against the session log).

What:
- backlog.config.yml: add Merged, keeping the other five statuses.
- A Merged card carries the frontmatter line merged_into: TASK-N, naming a card in this backlog.
- packages/tooling/src/dev/trackerTasks.ts, backlogLint.ts and backlogTrend.ts treat only Done and Ruled Out as closed. Without a change a Merged card counts as open: it would need triage labels and show up in the digest as startable work.
- .claude/rules/06-backlog.md names exactly two exits. Add this one.

Acceptance:
- A Merged card is left out of the open list and the triage check, and counts as closed in the weekly trend, each with a test.
- The lint fails a Merged card whose merged_into is missing or names no card.
- Cards already closed because they were folded into another are switched to Merged.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3176 (e2fcda7e4): added Merged status to backlog.config.yml, excluded Merged from openTasks(), added checkMergedTasks() for merged_into validation, updated backlog/posture rules, and relabeled 73 previously folded cards to Merged.
<!-- SECTION:NOTES:END -->
