---
id: TASK-1657
title: Guard cited test titles in code comments
status: To Do
assignee: []
created_date: '2026-12-04T15:26:24Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1633000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ai-worker JSDoc now cites ~10 test titles verbatim (PR #2882); renaming a cited test leaves the comment stale with no failing check — claude-review r2 flagged this as a new dangling-reference class.
What: a guard probe or CI check that extracts title citations of the shape file.test.ts plus a quoted title from code comments and asserts each title exists in the cited file.
Promote when: title-citing spreads beyond PR #2882 (the reviewer stated condition for building it).
<!-- SECTION:DESCRIPTION:END -->
