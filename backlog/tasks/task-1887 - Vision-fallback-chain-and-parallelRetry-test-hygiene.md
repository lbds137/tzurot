---
id: TASK-1887
title: Vision fallback chain and parallelRetry test hygiene
status: To Do
assignee: []
created_date: '2026-12-23T06:37:01Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1847000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1543: Widen visionFallbackChain A4 and A3 to the two-stamped fallback fixture
  Acceptance: the two-stamped A4 case exists, and a canary that removes the keyless filter for the floor turns it red.
- [ ] TASK-1544: parallelRetry tests leak fake timers; tier-count wording; constant name
  Acceptance: afterEach restores real timers; one sentence states the bound; rename done or declined with a reason.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
