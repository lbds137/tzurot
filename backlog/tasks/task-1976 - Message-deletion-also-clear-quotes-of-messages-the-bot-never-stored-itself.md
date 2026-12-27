---
id: TASK-1976
title: 'Message deletion: also clear quotes of messages the bot never stored itself'
status: To Do
assignee: []
created_date: '2026-12-27T16:37:57Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1934000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deleting a message already clears stored copies of it. The same should hold when only a quote of it was stored.

What: applyLiveDeletes, the ids with no matching history row.

Acceptance: a component test deletes a message that exists only as a quote and finds no copy left.
<!-- SECTION:DESCRIPTION:END -->
