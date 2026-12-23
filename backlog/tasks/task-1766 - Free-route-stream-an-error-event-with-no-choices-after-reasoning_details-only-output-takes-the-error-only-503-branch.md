---
id: TASK-1766
title: >-
  Free-route stream: an error event with no choices after reasoning_details-only
  output takes the error-only 503 branch
status: Done
assignee: []
created_date: '2026-12-14T07:42:20Z'
updated_date: '2026-12-14T13:44:06Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1730000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ChoiceAccumulator.hasOutput counts content and reasoning text only, so an error chunk without choices that arrives after reasoning_details-only output yields the error-only body (503 via trySurfaceOkErrorBody) instead of the finish_reason error completion. The documented OpenRouter shape (error + choices) is covered by errorHadChoices, so this is an off-spec edge. Both branches end retryable. What: decide whether hasOutput should count reasoning_details; widening it also moves the truncated-EOF branch. File: services/ai-worker/src/services/modelFactory/openRouterStreamReassembly.ts (5 lines of max-lines headroom). Acceptance: a unit test pins the chosen branch for details-only output then an error chunk with no choices. Found by the TASK-1765 cloud unit.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in #2938 with TASK-1767: hasOutput counts reasoning_details carrying text.
<!-- SECTION:NOTES:END -->
