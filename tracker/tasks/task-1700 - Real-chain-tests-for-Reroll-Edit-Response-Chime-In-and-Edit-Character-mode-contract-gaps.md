---
id: TASK-1700
title: >-
  Real-chain tests for Reroll, Edit Response, Chime In and Edit Character
  (mode-contract gaps)
status: To Do
assignee: []
created_date: '2026-12-06T15:19:50Z'
labels:
  - area:testing
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1673000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the TASK-1604 retro found each mode pinned mostly by tests that mock the seam they would need (rerollTurn.test.ts:44 mocks buildContext; editResponse.test.ts mocks userClient; characterTurn.test.ts mocks MessageContextBuilder; update.test.ts mocks prisma; dashboard.test.ts mocks api.js). Each mode needs one real-chain test with only Discord, the model client and Prisma (PGLite) faked, shown red under a recorded mutation (02-code-standards § A New Mode Into an Existing Pipeline Needs a Mode Contract). Smaller unpinned rows from the retro ride these tests: chime-in incognito:false epoch retention, dedup key ignoring incognito (RedisDeduplicationCache.ts:241-253), weigh-in reroll bounded-anchor delete pass, NO_MENTIONS on edit calls, slug uniqueness race (no P2002 mapping, update.ts:288), cleared required field silently ignored, isPublic accepted by the update schema but dropped, editedAt written by both the PATCH and the sync, thinkingContent stale after an edit, displayName overwritten with name when omitted (update.ts:94-99), memory createdAt skew under reroll (LongTermMemoryService.ts:188 vs rerollCommit.ts:107), sync edit pass under reroll. Owner product calls (tag fan-out visibility between characters; reroll duplicate detection and usage rows) need an Owner question before being built. Retro tables: TASK-1604 notes.
What: one real-chain test per mode; file any bug a test exposes.
Acceptance: four tests exist, each with its mutation shown red.
<!-- SECTION:DESCRIPTION:END -->
