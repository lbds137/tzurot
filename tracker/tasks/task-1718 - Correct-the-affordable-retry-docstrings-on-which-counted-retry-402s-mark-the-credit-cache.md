---
id: TASK-1718
title: >-
  Correct the affordable-retry docstrings on which counted retry 402s mark the
  credit cache
status: Done
assignee: []
created_date: '2026-12-09T01:05:20Z'
updated_date: '2026-12-14T21:15:08Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1690000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 round-5 review finding 2. The handleOpenRouter402AffordableRetry docstring (services/ai-worker/src/services/openRouterAffordableRetry.ts:145, Already CREDIT_EXHAUSTION rethrow unchanged) does not say that this path IS marked, by LLMInvoker.cacheCreditExhaustionOnFailure inside invokeWithRetry (LLMInvoker.ts:345), so a reader concludes counted retry 402s never demote later turns. The two sibling gates also differ: markAndThrowCreditExhaustion checks keyProvenance user, the LLMInvoker gate checks only cacheKeyId not system; they agree only because authCacheKeyId maps system provenance to system.
What: state the LLMInvoker marking in the handler docstring; add the provenance equivalence to one sibling-gate comment; replace the literal 1024 in the cacheCreditExhaustionOnFailure, isAccountCreditExhaustion and parseApiError prose with AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS (round-5 nit 4).
Acceptance: docstrings match the code paths; no bare 1024 left in that prose.
<!-- SECTION:DESCRIPTION:END -->
