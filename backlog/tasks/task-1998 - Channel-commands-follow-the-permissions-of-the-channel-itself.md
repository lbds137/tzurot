---
id: TASK-1998
title: 'Channel commands follow the permissions of the channel itself'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1956000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: /channel activate, deactivate and browse, and /deny, look at the member's server-wide permissions. A channel can grant or take away Manage Messages for itself, and channel/settings.ts already follows that.

What: use the interaction's effective channel permissions (interaction.memberPermissions) in the three helpers of services/bot-client/src/utils/permissions.ts, the way channel/settings.ts does. Check every caller: a command whose scope is the whole server may rightly need the server-wide value.

Acceptance: tests for a permission taken away in one channel and for one granted only there.
<!-- SECTION:DESCRIPTION:END -->
