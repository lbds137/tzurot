---
id: TASK-1820
title: Preserve reroll recovery record until settlement completes
status: To Do
assignee: []
created_date: '2026-12-20T18:38:14Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1783000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: claimInflight in services/bot-client/src/services/character/rerollInflight.ts reads and deletes the Redis repair record before gateway abort and Discord edits finish, so a crash during recovery permanently loses the repair state.

What: claim the record by updating ownership to the current boot ID instead of deleting on read, and delete the record only after recovery reaches a terminal settled or dropped verdict.

Acceptance: unit tests verify claim preserves the record in Redis during settlement and deletes only on terminal completion.
<!-- SECTION:DESCRIPTION:END -->
