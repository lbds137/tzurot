---
id: TASK-1804
title: Close submit-then-track gap on DM-session and slash reply paths
status: To Do
assignee: []
created_date: '2026-12-20T16:41:07Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1767000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/bot-client/src/services/PersonalityMessageHandler.ts:70-84 and services/bot-client/src/services/character/characterTurn.ts:401-412 await gateway submit before calling jobTracker.trackJob, leaving a one-network-hop window where a fast result arrives before tracking and drops as unknown.

What: pre-register or buffer early arrivals before submit completes on DM-session and slash paths.

Acceptance: unit tests pin that a result arriving immediately as submit resolves is not dropped as unknown.
<!-- SECTION:DESCRIPTION:END -->
