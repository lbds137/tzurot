---
id: TASK-1803
title: Persist or recover CoalescingHoldRegistry entries across graceful restarts
status: To Do
assignee: []
created_date: '2026-12-20T16:38:52Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1766000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: CoalescingHoldRegistry stores entries and pendingReleases only in process memory (services/bot-client/src/services/CoalescingHoldRegistry.ts:5-8,63,77) and clears them in MultiTagCoordinator.beginShutdown (:439), so a graceful restart drops the held activation reply silently (related: TASK-1459, TASK-1461).

What: persist held coalescing triggers or flush/re-enqueue them during graceful shutdown recovery so held replies survive deploys.

Acceptance: a held activation trigger is preserved across shutdown/recovery in unit tests.
<!-- SECTION:DESCRIPTION:END -->
