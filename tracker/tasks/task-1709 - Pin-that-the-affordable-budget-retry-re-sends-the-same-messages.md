---
id: TASK-1709
title: Pin that the affordable-budget retry re-sends the same messages
status: To Do
assignee: []
created_date: '2026-12-09T00:28:52Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1681000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 mode contract GAP. invokeWithAffordableBudgetRetry passes params.messages to both calls (code-reading only).
What: a seam test asserting the retry ChatOpenAI invoke receives the identical message array.
Acceptance: test goes red if the retry rebuilds or drops messages.
<!-- SECTION:DESCRIPTION:END -->
