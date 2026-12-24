---
id: TASK-1948
title: 'Prompt rebuild: two review lows on the cleanup errors'
status: To Do
assignee: []
created_date: '2026-12-24T20:12:17Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1906000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the review of PR 3085 passed with two low findings in the rebuild tool. Operator tool only; no service calls it.

What:
- `createMemoryRetriever` in services/ai-worker/src/services/eval/promptRebuildQueries.ts: when the embedding model fails to start and `shutdown()` also rejects, the shutdown error hides the message that says to pass --skip-embeddings. Keep the first error.
- `executeRebuildAndDispose` in services/ai-worker/src/scripts/rebuildPromptSample.ts: the dispose error is printed without a label. Say that it came from the cleanup.

Acceptance: one test per point, each shown red first.
<!-- SECTION:DESCRIPTION:END -->
