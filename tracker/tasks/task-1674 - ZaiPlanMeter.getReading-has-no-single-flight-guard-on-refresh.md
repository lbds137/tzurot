---
id: TASK-1674
title: ZaiPlanMeter.getReading has no single-flight guard on refresh
status: To Do
assignee: []
created_date: '2026-12-05T17:09:48Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1647000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/ai-worker/src/services/ZaiPlanMeter.ts:84-135 — after nextFetchAfterMs passes, every concurrent admission starts its own refresh() (up to 10s timeout each) against the z.ai quota endpoint with the owner key, and each waits on it, contradicting the hung-meter-must-not-stall comment.

What: share one in-flight promise (this.inflight ??= this.refresh(...).finally(...)).

Acceptance: a test with two concurrent getReading calls asserting one fetch.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
