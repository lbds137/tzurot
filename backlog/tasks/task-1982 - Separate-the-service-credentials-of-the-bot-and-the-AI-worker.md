---
id: TASK-1982
title: Separate the service credentials of the bot and the AI worker
status: To Do
assignee: []
created_date: '2026-12-27T16:47:32Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1940000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: both services share one internal credential, so the gateway cannot tell them apart.

What: decide between one credential per service and a narrower set of routes for the worker.

Acceptance: the choice and its reason are written here before any code.
<!-- SECTION:DESCRIPTION:END -->
