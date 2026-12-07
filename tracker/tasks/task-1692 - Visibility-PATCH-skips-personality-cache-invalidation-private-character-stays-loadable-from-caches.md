---
id: TASK-1692
title: >-
  Visibility PATCH skips personality cache invalidation (private character stays
  loadable from caches)
status: Done
assignee: []
created_date: '2026-12-06T15:16:21Z'
updated_date: '2026-12-07T00:19:18Z'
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

Shipped in PR #2893 (`f01ac2fce`): `visibility.ts` now calls `cacheInvalidationService.invalidateAll()` via `tryInvalidateCache` on visibility change, pinned by a red-first test (3/13 -> 13/13). Review premise correction: Postgres `trigger_personality_cache_invalidation` (`prisma/migrations/20251119231105_optimize_cache_invalidation_for_llm_configs/migration.sql:51-56`) → `DatabaseNotificationListener` (`services/api-gateway/src/index.ts:312-316`) already emits `{ type: 'personality', personalityId }` on every `personalities` `UPDATE` while the LISTEN connection is live, and `HttpPersonalityLoader.invalidatePersonality()` clears both tiers; PR #2893 hardens the visibility route against LISTEN-connection loss and aligns it with `routes/admin/updatePersonality.ts`.
<!-- SECTION:DESCRIPTION:END -->
