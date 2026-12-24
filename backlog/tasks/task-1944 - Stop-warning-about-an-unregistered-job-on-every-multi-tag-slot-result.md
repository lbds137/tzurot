---
id: TASK-1944
title: Stop warning about an unregistered job on every multi-tag slot result
status: To Do
assignee: []
created_date: '2026-12-24T16:22:36Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1902000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: bot-client logs the warning "Result for unregistered job - delivering immediately" on normal replies, so the line cannot do its job of flagging a missing registerJob call. Prod, 2026-12-24: both replies after the 3.2.0 deploy logged it, and the previous deployment logged it 20 times. Both 3.2.0 replies were saved and delivered, so this is log noise, not a delivery fault.

Cause, read in the code and matched to one prod reply: the results listener in services/bot-client/src/index.ts sends every tracked job through ResponseOrderingService.handleResult under its slot job id, but MultiTagCoordinator registers only the group id (registerJob with entry.groupId). The slot result takes the unregistered path, reaches the coordinator, and the group flush then goes through the ordering service under the group id, which is registered. Channel order is kept at the group level.

What: let the listener hand coordinator-owned slot results straight to the handler, or have the ordering service tell a coordinator-owned job from a truly unregistered one. Keep the warning for the real case.

Acceptance: a normal multi-tag reply logs no unregistered-job warning, a tracked job that nobody registered still does, and group ordering tests stay green.
<!-- SECTION:DESCRIPTION:END -->
