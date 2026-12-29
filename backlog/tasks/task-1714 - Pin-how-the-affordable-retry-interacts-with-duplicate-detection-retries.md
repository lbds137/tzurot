---
id: TASK-1714
title: Pin how the affordable retry interacts with duplicate-detection retries
status: Merged
merged_into: TASK-1890
assignee: []
created_date: '2026-12-09T00:31:13Z'
updated_date: '2026-12-23T06:38:29Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1686000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 round-4 finding 6. Each retryConfig re-invocation runs through invokeWithAffordableBudgetRetry, so a low balance pays a 402 plus a capped retry per duplicate retry, eating the llmDeadline budget.
What: a test or a deliberate guard (one affordable retry per turn).
Acceptance: behaviour pinned by a test.

Folded into TASK-1890 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1890 tracks it.
<!-- SECTION:DESCRIPTION:END -->
