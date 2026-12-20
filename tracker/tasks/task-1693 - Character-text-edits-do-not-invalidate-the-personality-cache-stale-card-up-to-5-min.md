---
id: TASK-1693
title: >-
  Character text edits do not invalidate the personality cache (stale card up to
  5 min)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T15:16:42Z'
updated_date: '2026-12-20T11:48:31Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1666000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the user PUT route invalidates only on avatar, voice and slug changes (services/api-gateway/src/routes/user/personality/update.ts:334-349, checked at 0e75f7655). Name, characterInfo, traits, errorMessage and tags edits leave the 5 min LoadedPersonality caches in ai-worker and bot-client stale. update.test.ts:811 pins the no-invalidate behavior as intended, so the suite enshrines it. The admin route invalidates on every update. Code-read only (TASK-1604 Edit Character retro).
What: decide whether the skip is deliberate; if not, invalidate on any update and change the :811 test (an assertion change, so owner-visible in the PR).
Acceptance: an edit of characterInfo is visible to the next generation without waiting for TTL, pinned by a test.

Note (2026-12-06, PR #2893 review): `trigger_personality_cache_invalidation` (`prisma/migrations/20251119231105_optimize_cache_invalidation_for_llm_configs/migration.sql:51-56`) runs `AFTER UPDATE ON personalities WHEN (OLD.updated_at IS DISTINCT FROM NEW.updated_at)` and sends `pg_notify('cache_invalidation', { type: 'personality', personalityId })`, which `DatabaseNotificationListener` (`services/api-gateway/src/index.ts:312-316`) forwards to Redis pub/sub. Check whether that trigger already invalidates `PersonalityService` and `HttpPersonalityLoader` on text edits when `DatabaseNotificationListener` is connected — if so, this task is defense-in-depth hardening against LISTEN-connection loss (like PR #2893) rather than a live 5-min staleness bug under normal operation.
<!-- SECTION:DESCRIPTION:END -->
