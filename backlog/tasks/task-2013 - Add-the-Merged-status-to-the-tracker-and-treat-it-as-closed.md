---
id: TASK-2013
title: Add the Merged status to the tracker and treat it as closed
status: Merged
assignee: []
created_date: '2026-12-28T13:20:21Z'
updated_date: '2026-12-29T00:58:23Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1971000
merged_into: TASK-1932
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the fleet repo standard has six statuses and this tracker lacks Merged (Deck Platform TASK-1206, 2026-12-28). A Merged card was folded into another one and names it with merged_into: TASK-N.

What: add Merged to statuses in backlog.config.yml, and exclude it in openTasks (packages/tooling/src/dev/trackerTasks.ts), which today drops only done and ruled out, so lint, trend and the deferred checks would count a Merged card as open. Sweep the other places that list the closed statuses (digest, rules text), and check that lint accepts the merged_into field.

Acceptance: a Merged card is left out of the open pool, with a test row beside the Ruled Out ones, and pnpm ops backlog passes on a card that uses it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Merged into TASK-1932 (shipped in PR #3176, e2fcda7e4).
<!-- SECTION:NOTES:END -->
