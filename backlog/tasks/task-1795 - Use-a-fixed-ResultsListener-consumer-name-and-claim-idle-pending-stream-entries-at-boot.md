---
id: TASK-1795
title: >-
  Use a fixed ResultsListener consumer name and claim idle pending stream
  entries at boot
status: Done
assignee: []
created_date: '2026-12-20T16:29:48Z'
updated_date: '2026-12-25T07:31:47Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1758000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/bot-client/src/services/ResultsListener.ts:22 uses bot-PID as the Redis stream consumer name and has no XAUTOCLAIM/XCLAIM/XPENDING handling (:134-166). Pending-entry recovery only works across restarts because container PID is accidentally 1, and overlapping replicas would split the stream without claiming abandoned PEL entries. docs/reference/architecture/system-model.md:131 notes single-replica ordering without recording the non-overlapping deploy requirement.

What: replace bot-PID with a fixed deliberate consumer name, claim idle pending entries at boot, and document the required single-replica non-overlapping deploy setting beside system-model.md:131.

Acceptance: ResultsListener uses a fixed consumer name, claims idle pending entries on startup (unit-tested), and system-model.md records the non-overlapping deploy requirement.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3094 (65be0f3ab); 4 r4 lows logged in next-pr-lows.md for TASK-1796.
<!-- SECTION:NOTES:END -->
