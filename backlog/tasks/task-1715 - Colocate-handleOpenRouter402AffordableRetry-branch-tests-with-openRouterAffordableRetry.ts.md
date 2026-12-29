---
id: TASK-1715
title: >-
  Colocate handleOpenRouter402AffordableRetry branch tests with
  openRouterAffordableRetry.ts
status: Merged
merged_into: TASK-1890
assignee: []
created_date: '2026-12-09T00:31:38Z'
updated_date: '2026-12-23T06:38:29Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1687000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 round-4 finding 8. The handler branch tests still live in modelInvocation.test.ts after the module extraction (Core Principle 3).
What: move the handler-branch tests next to the module.
Acceptance: openRouterAffordableRetry.test.ts covers every handler branch.

Folded into TASK-1890 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1890 tracks it.
<!-- SECTION:DESCRIPTION:END -->
