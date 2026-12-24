---
id: TASK-1940
title: >-
  Decide what a live copy of a soft-deleted user row gets back from identity
  recovery
status: To Do
assignee: []
created_date: '2026-12-24T08:46:41Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1898000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: `getUserIdentitiesByDiscordIds` (`services/ai-worker/src/services/context/PrismaContextDataSource.ts:224`) matches user rows by Discord message id with no `deletedAt` filter. When a stored row is soft-deleted but its message is still visible in Discord, the live copy gets the author persona id and name back, and so can bring the persona card into the prompt. Found by reading the code during TASK-1837; no runtime case observed.

What: first confirm with a real-chain test that a live copy of a soft-deleted row reaches recovery (the merge or another filter may drop it earlier). If it does, decide what it should get.

Trap: do not just add `deletedAt: null` to the query. `ContextAssembler.ts:555` runs recovery before the BLOCK denylist, which reads the recovered persona id, and TASK-1837 (PR 3077) carries the stored turn mode through the same lookup. A filtered row would lose both. A likely shape is to return the deleted state with the identity and refuse only the persona card.

Acceptance: a real-chain test shows what a live copy of a soft-deleted row contributes to the prompt, a blocked author stays blocked, and an anonymous summon still earns no card.
<!-- SECTION:DESCRIPTION:END -->
