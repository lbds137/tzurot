---
id: TASK-1716
title: Expose the resolved max_tokens on ChatModelResult for the 402 affordable retry
status: To Do
assignee: []
created_date: '2026-12-09T00:37:01Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1688000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 round-2 nit 8 / round-4 finding 7. handleOpenRouter402AffordableRetry recomputes requestedMaxTokens via getEffectiveMaxTokens from modelCallConfig instead of reading what createChatModel actually built; the two can drift if either input path changes.
What: return the resolved maxTokens on ChatModelResult (ModelFactory createChatModel, LLMInvoker getModel, the mock fixture) and pass it through AffordableBudgetInvokeParams.
Acceptance: the handler compares against the built value; a test pins that the compared value equals the one sent.
<!-- SECTION:DESCRIPTION:END -->
