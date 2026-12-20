---
id: TASK-1798
title: >-
  Show a timeout notice on DM-session and slash reply paths instead of silent
  tracker release
status: To Do
assignee: []
created_date: '2026-12-20T16:33:22Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1761000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner ruling (2026-12-20): lost or timed-out replies must always show a short user-facing notice in channels, DMs, and slash commands. Today JobTracker (services/bot-client/src/services/JobTracker.ts:486-503) quietly releases DM-session and slash trackers after 40 minutes with no user notice.

What: send a short timeout notice to the user on DM-session and slash reply timeouts instead of silent tracker cleanup, matching the channel timeout notice contract.

Acceptance: unit tests pin that DM-session and slash reply timeouts deliver a user-facing notice rather than silently dropping the tracker.
<!-- SECTION:DESCRIPTION:END -->
