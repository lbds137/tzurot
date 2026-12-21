---
id: TASK-1812
title: Extend memory forget command to derived digests and facts
status: Done
assignee: []
created_date: '2026-12-20T18:27:01Z'
updated_date: '2026-12-21T02:17:44Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1775000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: POST /api/user/memory/incognito/forget deletes recent memories in the timeframe window but leaves previously generated digests and extracted facts derived from those memories untouched.

What: invalidate/clear affected persona-personality digests and retire facts sourced from the deleted memories when forget executes.

Acceptance: tests confirm forget clears affected digest state and retires facts linked to deleted memories.
<!-- SECTION:DESCRIPTION:END -->
