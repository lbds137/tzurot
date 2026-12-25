---
id: TASK-1815
title: Note memory retirement in own-scope /history purge confirmation
status: Done
assignee: []
created_date: '2026-12-20T18:29:55Z'
updated_date: '2026-12-25T06:52:18Z'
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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3096 (e6ec3a037): own-scope /history purge confirmation now includes owner-approved memory-retirement notice and unit test pins both scopes.
<!-- SECTION:NOTES:END -->
