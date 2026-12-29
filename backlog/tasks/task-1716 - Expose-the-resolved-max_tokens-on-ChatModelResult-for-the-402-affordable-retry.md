---
id: TASK-1716
title: Expose the resolved max_tokens on ChatModelResult for the 402 affordable retry
status: Merged
merged_into: TASK-1890
assignee: []
created_date: '2026-12-09T00:37:01Z'
updated_date: '2026-12-23T06:38:29Z'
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

Folded into TASK-1890 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1890 tracks it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Review leftovers that belong to this task (read against the code 2026-12-17, still open then):
- L004.3 affordable retry: Pin the retry's cacheKeyId forwarding, reword the sibling-gate comment to equivalence-not-agreement, and use AI_DEFAULTS.MAX_TOKENS in the boundary test. [modelInvocation.test.ts:608-610 pins the second invoke with `{ model: retryModel }` only (no cacheKeyId) and the propagation test at :840-853 has no arg pin; openRouterAffordableRetry.ts:125-129 still says 'The two ...]
<!-- SECTION:NOTES:END -->
