---
id: TASK-1802
title: >-
  Use Discord message.createdTimestamp instead of post-context Date.now for
  reply ordering
status: To Do
assignee: []
created_date: '2026-12-20T16:36:57Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1765000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/bot-client/src/services/character/PersonalityChatManager.ts:272 sets userMessageTime = new Date() after awaiting buildContext (:260-263) and persistTriggerMessage (:268), so two closely spaced messages are ordered by context-build completion time rather than Discord send time.

What: derive userMessageTime from new Date(message.createdTimestamp) (and audit MultiTagCoordinator.ts:150 for the same pattern).

Acceptance: unit tests pin that ordering timestamps reflect message.createdTimestamp rather than post-context wall time.
<!-- SECTION:DESCRIPTION:END -->
