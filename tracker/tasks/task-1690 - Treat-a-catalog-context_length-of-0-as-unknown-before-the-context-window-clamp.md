---
id: TASK-1690
title: Treat a catalog context_length of 0 as unknown before the context-window clamp
status: Done
assignee: []
created_date: '2026-12-06T14:50:21Z'
updated_date: '2026-12-09T17:20:25Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1663000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ModelCapabilityChecker.ts:133 accepts any numeric context_length, including 0. clampContextWindow (packages/common-types/src/utils/contextWindowCap.ts:62-67) would then return 0, which zeroes the memory and history budgets even when the configured window is valid. Unobserved in prod: OpenRouter meta-routers report null, not 0. Found by the cross-family review of TASK-1680.
What: require context_length > 0 in ModelCapabilityChecker (or treat a non-positive cap as no cap in clampContextWindow); add a test with a 0 catalog entry.
Acceptance: the 0 case gives a non-zero window; the test goes red without the guard.
<!-- SECTION:DESCRIPTION:END -->
