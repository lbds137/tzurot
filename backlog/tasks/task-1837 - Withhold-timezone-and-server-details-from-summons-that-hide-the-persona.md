---
id: TASK-1837
title: Withhold timezone and server details from summons that hide the persona
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-21T23:25:00Z'
updated_date: '2026-12-24T07:51:25Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1799000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a summon without a persona should carry no invoker details it does not need.

What: use the default timezone, do not ship the invoker server details, and keep the persona card out of later turns when it would come only from such a row.

Acceptance: one real-chain test of a summon with a message followed by a normal turn. Depends on TASK-1835.
<!-- SECTION:DESCRIPTION:END -->
