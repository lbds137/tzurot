---
id: TASK-1791
title: Close multi-tag job ownership race during parallel slot submission
status: Done
assignee: []
created_date: '2026-12-20T16:23:37Z'
updated_date: '2026-12-20T18:25:02Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1754000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: MultiTagCoordinator.startFanOut submits N slots via Promise.all (services/bot-client/src/services/MultiTagCoordinator.ts:154-156) where each submitSlot calls jobTracker.trackJob (:482), but jobToGroup and entries are populated only after Promise.all completes (:227-230). A fast result arriving while a sibling slot is still submitting sees ownsJob false in services/bot-client/src/handlers/MessageHandler.ts:161, delivers as a single-personality reply (:205,:241), and leaves the group waiting until the 18-minute safety timeout while holding the channel ordering queue.

What: register group ownership synchronously per slot as each jobId is tracked, buffer early results while the group is still assembling, apply them on assembly completion (including degrade/shutdown edge cases), and update the misleading comment at MultiTagCoordinator.ts:210-222.

Acceptance: a failing-first unit test reproduces a slot result arriving while a sibling submit promise is still pending; after the fix the result buffers inside the group, flushes in slot order once assembly and sibling results finish, and does not fall through to single-reply delivery.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Fixed in PR #2983 (9320746af): registered multi-tag job ownership synchronously per slot before jobTracker.trackJob, buffered early arrivals across submit + putEntry, handled all-early flush / putEntry degrade / mid-assembly shutdown, and added 8 unit tests + 5 assembly helper tests.
<!-- SECTION:NOTES:END -->
