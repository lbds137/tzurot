---
id: TASK-1860
title: Failed memory saves could be stored after the user cleared their memories
status: Done
assignee: []
created_date: '2026-12-22T17:48:41Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1821000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a failed save waits in pending_memories and was retried after purge, batch delete, incognito forget or history purge, so a cleared memory could come back. Found by the 3.0.0 release review (#3023).

What: fixed in #3025. Clearing paths delete pending rows first, and the insert is guarded by the pending row with FOR KEY SHARE.

Acceptance: tests/e2e/pendingMemoryForget.integration.test.ts pins both orderings on real Postgres.
<!-- SECTION:DESCRIPTION:END -->
