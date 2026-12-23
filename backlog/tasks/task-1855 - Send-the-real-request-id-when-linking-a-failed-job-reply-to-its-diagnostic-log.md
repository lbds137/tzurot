---
id: TASK-1855
title: Send the real request id when linking a failed job reply to its diagnostic log
status: Done
assignee: []
created_date: '2026-12-22T05:40:59Z'
updated_date: '2026-12-23T07:09:24Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1816000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when a job fails or is lost, bot-client builds the error result with requestId set to the BullMQ job id (services/bot-client/src/services/JobFailureListener.ts:49; the orphaned-job notice does the same). The job id is llm-<requestId> (services/api-gateway/src/utils/jobChainOrchestrator.ts:403), and the gateway looks the diagnostic row up by the bare requestId (handleUpdateDiagnosticResponseIds in services/api-gateway/src/routes/admin/diagnostic.ts). So the update matches no row, the Discord message ids of the error notice are never recorded, and a warning is logged. Found by reading the code, not observed at runtime.

What: pass the bare request id on both paths. First check whether a failed or lost job ever has a diagnostic row; if it never does, drop the call on these paths instead.

Acceptance: a test on each path shows the id sent to updateDiagnosticResponseIds is the one the gateway stores, or that no call is made.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in #3036. The slash error sender's id is covered by reading only; its failed-result test rides TASK-1835 slice B (carried lows, #3036 round 1).
<!-- SECTION:NOTES:END -->
