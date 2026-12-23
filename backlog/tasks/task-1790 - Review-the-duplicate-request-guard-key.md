---
id: TASK-1790
title: Review the duplicate-request guard key
status: Done
assignee: []
created_date: '2026-12-20T16:21:24Z'
updated_date: '2026-12-21T05:34:24Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1753000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: request deduplication currently keys on character name and message text in services/api-gateway/src/utils/RedisDeduplicationCache.ts:241-253 and returns the cached job id without a duplicate indicator in services/api-gateway/src/routes/ai/generate.ts:107-117.

What: key deduplication on character id and attachments as well as message text, return a duplicate flag from the gateway, and handle duplicate responses cleanly on the bot side without replacing an active job tracker entry (services/bot-client/src/services/JobTracker.ts:235-238, services/bot-client/src/services/MultiTagCoordinator.ts:227-230,482).

Acceptance: distinct attachments and same-named characters do not share a dedup key; duplicate gateway responses carry a duplicate indicator handled cleanly by bot-client without dropping active tracking; unit tests cover both sides.
<!-- SECTION:DESCRIPTION:END -->
