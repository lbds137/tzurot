---
id: TASK-1964
title: 'BullMQ 6 review leftovers: stale test header and old scheduler names'
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-26T23:51:18Z'
updated_date: '2026-12-27T01:15:37Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1922000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two low notes from the PR 3116 review that merged with it.
1. The header of packages/tooling/src/inspect/queue.test.ts says queue behaviour is only checked by hand against a real Redis. The file now tests the stats display too, so the note is out of date.
2. registerRepeatableJobs and REPEATABLE_JOB_SCHEDULE keep the BullMQ 5 word while the log text, module doc and 01-architecture.md say job scheduler. Rename both.
Acceptance: the header matches what the file tests, and git grep for registerRepeatableJobs and REPEATABLE_JOB_SCHEDULE finds nothing in services or packages.
<!-- SECTION:DESCRIPTION:END -->
