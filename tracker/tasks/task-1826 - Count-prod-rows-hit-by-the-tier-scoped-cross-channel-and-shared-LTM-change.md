---
id: TASK-1826
title: Count prod rows hit by the tier-scoped cross-channel and shared-LTM change
status: To Do
assignee: []
created_date: '2026-12-21T04:43:07Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1789000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: #2995 made crossChannelHistoryEnabled and shareLtmAcrossPersonalities ignore a true at personality and channel tier. Existing rows with true stop working silently after deploy; whether anyone relied on them is unmeasured (user-visible).
What: read-only prod count of personalities.config_defaults and channel_settings.config_overrides rows holding either field true (names and counts only, no values of other fields). Use dev-psql / ops read path, not a write.
Acceptance: count recorded on this task; if >0, add a release-notes line to the next cut (beta.263) and decide whether affected owners get a notice.
<!-- SECTION:DESCRIPTION:END -->
