---
id: TASK-1863
title: Clearing memories can say nothing was found when something was cleared
status: To Do
assignee: []
created_date: '2026-12-22T17:53:11Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1824000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: batch delete that removes only saves waiting for a retry, and forget that marks only history turns, both reply that no memories were found. The user is told nothing happened when something did.

What: branch the reply in memoryBatchHelpers.ts (countToDelete is 0 but pendingDeleted is not) and in handleForget in memoryIncognito.ts (deletedCount is 0 but historyMarkedCount is not). Sources: #3025 review finding 2, #2990 round 2 (b).

Acceptance: each case has a test on the reply text, and the wording is shown to the owner first.
<!-- SECTION:DESCRIPTION:END -->
