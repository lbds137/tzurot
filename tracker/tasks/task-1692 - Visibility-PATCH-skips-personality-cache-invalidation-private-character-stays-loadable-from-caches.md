---
id: TASK-1692
title: >-
  Visibility PATCH skips personality cache invalidation (private character stays
  loadable from caches)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T15:16:21Z'
updated_date: '2026-12-06T23:49:12Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1665000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/routes/user/personality/visibility.ts writes isPublic with no cache invalidation (grep for invalidat in that file returns nothing; checked at 0e75f7655), while the admin route invalidates all on a visibility change (routes/admin/updatePersonality.ts:85-110). LoadedPersonality caches carry a 5 min TTL (PersonalityService.ts:27-29, HttpPersonalityLoader.ts:58), so a character made private may stay loadable for other users for up to 5 min. Code-read only (TASK-1604 Edit Character retro); whether the access check reads isPublic from the cached object is unverified.
What: invalidate on visibility change, mirroring the admin route; add a test that fails without it.
Acceptance: a visibility PATCH triggers invalidation, pinned by a test shown red under a recorded mutation.
<!-- SECTION:DESCRIPTION:END -->
