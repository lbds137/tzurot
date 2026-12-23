---
id: TASK-1805
title: >-
  Sweep stale pipeline timeout and edit-event comments in JobFailureListener and
  RedisService
status: Done
assignee: []
created_date: '2026-12-20T16:43:23Z'
updated_date: '2026-12-23T07:09:26Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1768000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: stale comments describe obsolete behavior - services/bot-client/src/services/JobFailureListener.ts:12,122 says 10 min safety timeout (actual MULTI_TAG.COORDINATOR_TIMEOUT_MS is 18 min in packages/common-types/src/constants/message.ts:129) and services/ai-worker/src/services/RedisService.ts:232-235 claims Discord message edits arrive with the same message ID (no MessageUpdate handler exists). MultiTagCoordinator and jobChainOrchestrator comments are swept in their own fix PRs.

What: update the stale timeout and edit-event comments in JobFailureListener.ts and RedisService.ts to match live code.

Acceptance: comments accurately reflect the 18-minute coordinator timeout and current event handling.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in #3036.
<!-- SECTION:NOTES:END -->
