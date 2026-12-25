---
id: TASK-1797
title: >-
  Arm per-entry ordering timeout timers in ResponseOrderingService instead of
  lazy 5-minute cleanup checks
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-20T16:32:14Z'
updated_date: '2026-12-25T05:16:01Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1760000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ResponseOrderingService evaluates isTimedOut only inside processQueue (services/bot-client/src/services/ResponseOrderingService.ts:250-256), driven either by another arrival in that channel or by a 5-minute cleanup interval (:62,:115-120) with a 1.5x threshold (:339-345). In a quiet channel a buffered reply waits ~27-32 minutes instead of the configured 18 minutes (MAX_WAIT_MS).

What: arm a per-entry timer when a result is buffered so it releases at MAX_WAIT_MS rather than waiting for the 1.5x periodic sweep, cleaning up timers on delivery/shutdown.

Acceptance: fake-timer unit test proves a buffered reply in a quiet channel releases promptly at MAX_WAIT_MS rather than 1.5x MAX_WAIT_MS, with no timer leaks on normal delivery or shutdown.
<!-- SECTION:DESCRIPTION:END -->
