---
id: TASK-1822
title: Recover snapshot-completed multi-tag slots from queue results on restart
status: To Do
assignee: []
created_date: '2026-12-20T18:40:45Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1785000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: MultiTagRecovery.ts preserves slots marked completed in the crash snapshot without a result payload and later flushes them through the synthetic error path (No response received), turning paid replies into errors.

What: poll the queue for the job return value of snapshot-completed slots during recovery (matching the pending-slot path) so arrived replies deliver cleanly instead of falling back to errors.

Acceptance: unit tests confirm a snapshot-completed slot whose job result exists in the queue is recovered and delivered rather than flushed as an error.
<!-- SECTION:DESCRIPTION:END -->
