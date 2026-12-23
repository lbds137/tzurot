---
id: TASK-1890
title: '402 affordable retry: skip the wasted always-reasoning retry, and pin the rest'
status: To Do
assignee: []
created_date: '2026-12-23T06:38:11Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1850000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: six small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: TASK-1713 is a behaviour fix; the rest are tests and structure. TASK-1716 carries L004.3.

What:

- [ ] TASK-1709: Pin that the affordable-budget retry re-sends the same messages
  Acceptance: test goes red if the retry rebuilds or drops messages.
- [ ] TASK-1710: Pin LLMInvoker model-cache growth under per-N affordable retries
  Acceptance: test pins the bound.
- [ ] TASK-1713: Skip the wasted off-thinking retry for always-reasoning models below the minimal cap
  Acceptance: test shows no off retry for that band.
- [ ] TASK-1714: Pin how the affordable retry interacts with duplicate-detection retries
  Acceptance: behaviour pinned by a test.
- [ ] TASK-1715: Colocate handleOpenRouter402AffordableRetry branch tests with openRouterAffordableRetry.ts
  Acceptance: openRouterAffordableRetry.test.ts covers every handler branch.
- [ ] TASK-1716: Expose the resolved max_tokens on ChatModelResult for the 402 affordable retry
  Acceptance: the handler compares against the built value; a test pins that the compared value equals the one sent.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
