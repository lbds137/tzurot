---
id: TASK-1815
title: Note memory retirement in own-scope /history purge confirmation
status: To Do
assignee: []
created_date: '2026-12-20T18:29:55Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1778000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Own-scope /history purge retires long-term memories derived from deleted messages just like channel-wide purge, but only the channel-wide confirmation text mentions memory retirement.

What: add the same memory-retirement sentence (noting pinned/locked memories are kept) to the own-scope confirmation text in services/bot-client/src/commands/history/purge.ts.

Acceptance: unit test pins the updated own-scope confirmation copy.
<!-- SECTION:DESCRIPTION:END -->
