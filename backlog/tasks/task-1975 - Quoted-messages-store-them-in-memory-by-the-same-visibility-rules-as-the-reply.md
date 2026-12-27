---
id: TASK-1975
title: >-
  Quoted messages: store them in memory by the same visibility rules as the
  reply
status: To Do
assignee: []
created_date: '2026-12-27T16:36:47Z'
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
