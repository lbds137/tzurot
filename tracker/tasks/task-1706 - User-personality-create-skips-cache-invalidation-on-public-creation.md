---
id: TASK-1706
title: User personality create skips cache invalidation on public creation
status: Done
assignee: []
created_date: '2026-12-06T23:52:10Z'
updated_date: '2026-12-09T18:11:24Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1678000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/routes/user/personality/create.ts creates a personality with isPublic (line 65) with no cacheInvalidationService call, unlike routes/admin/createPersonality.ts:33-46 which calls invalidateAll() when isPublic is true. Because bot-client HttpPersonalityLoader caches misses in negativeCache for 60s (HttpPersonalityLoader.ts:41, 113), a newly created public character can miss routing for other users for up to 60s.
What: invalidate via tryInvalidateCache when a user creates a public personality (mirroring admin/createPersonality.ts), pinned by a unit test.
Acceptance: POST /api/user/personality with isPublic: true calls cacheInvalidationService.invalidateAll(), and isPublic: false does not; failure to invalidate still returns 201.
<!-- SECTION:DESCRIPTION:END -->
