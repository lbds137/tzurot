---
id: TASK-1975
title: >-
  Quoted messages: store them in memory by the same visibility rules as the
  reply
status: To Do
assignee: []
created_date: '2026-12-27T16:36:47Z'
updated_date: '2026-12-27T17:06:51Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1933000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: what a memory keeps of a quoted message should follow the same rules as what the reply was allowed to see, and stored text should reach the extraction model as data only.

What: MemoryPersistenceService and referenceScopeFilter for storage; a data-only fence in the extraction prompt.

Acceptance: tests for each quote source, and the extraction prompt test covers the fence. The first part, leaving quotes out of extraction, has its own task.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Scope added 2026-12-27: cover forwarded messages too, by storing them with their own marker (getEffectiveContentForPrompt is the entry point), and settle what happens to rows stored before that. Also decide whether the multi-line quote form (three > signs) should be dropped like single quote lines.

Review lows from PR #3138, to fold in here: (1) an episode left out of extraction should not feed `newestSourceAt` in `episodeGrouping.ts`; (2) `episodeTextForExtraction.ts`: a comment or test row saying that text without a marker which does not fit the template passes through unchanged on purpose; (3) the unit test for a normal-mode group with every episode left out should also assert `forceReextract: false`; (4) optional: a component test for the commit that only marks episodes done.
<!-- SECTION:NOTES:END -->
