---
id: TASK-2007
title: 'Forwarded messages: choose and apply one visibility rule'
status: To Do
assignee: []
created_date: '2026-12-28T09:21:16Z'
updated_date: '2026-12-28T13:19:28Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1965000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: forwarded messages should follow the visibility rule the other reference paths follow. Split from TASK-1978.

What: resolveForwardedOrigin and its cache and stored copy in bot-client, and SnapshotFormatter.buildForwardMarker, under one rule. Options are in the private notes.

Owner question: which visibility rule should forwarded messages follow?
Recommendation: the rule message links already follow, because then one rule covers both.

Acceptance: the chosen rule holds on both forward paths, with tests that match the link tests.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: owner-ruling
created: 2026-12-28T13:19:28Z

---

Owner ruling 2026-12-28: yes, the rule message links already follow. The original author and channel are named only when the person talking can open the original channel.

---
<!-- COMMENTS:END -->
