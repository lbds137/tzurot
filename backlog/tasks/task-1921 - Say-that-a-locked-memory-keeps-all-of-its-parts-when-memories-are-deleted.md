---
id: TASK-1921
title: Say that a locked memory keeps all of its parts when memories are deleted
status: To Do
assignee: []
created_date: '2026-12-23T23:04:01Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1880000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since PR 3063 a memory stored in several parts is kept whole when one part is locked, and the kept parts count as locked. Someone who locked one memory can read "3 locked memories were preserved". From the PR 3063 review, finding 2.

What: reword the count so it covers both cases, for example "3 memories kept: locked, or part of a locked memory". Texts: services/bot-client/src/commands/memory/batchDelete.ts (preview and result), services/bot-client/src/commands/memory/purge.ts (preview and result), services/api-gateway/src/routes/user/memoryBatch.ts and memoryBatchHelpers.ts.

Acceptance: every text that shows this count uses the same wording, and the tests pin it.
<!-- SECTION:DESCRIPTION:END -->
