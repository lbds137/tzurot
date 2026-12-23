---
id: TASK-1865
title: >-
  Forgetting by message can delete part of a chunked memory when one chunk is
  pinned
status: Done
assignee: []
created_date: '2026-12-22T18:32:48Z'
updated_date: '2026-12-23T02:48:02Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1826000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a long memory is stored as several rows sharing chunk_group_id. propagateDeletionToMemories (packages/conversation-history/src/memoryDeletionPropagation.ts:49) filters isLocked per row, so when one chunk is pinned the others are deleted and the pinned memory is left in pieces. Read from code; dev has no partly pinned group today (13 groups counted 2026-12-22).

What: a pin on any chunk keeps the whole group, with NULL chunk_group_id rows still deleted. Being fixed on the TASK-1800 slice A branch.

Acceptance: a component test with one pinned chunk keeps every chunk of that group and still forgets an unchunked memory of the same message.
<!-- SECTION:DESCRIPTION:END -->
