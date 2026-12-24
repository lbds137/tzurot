---
id: TASK-1793
title: >-
  Reconcile and redeliver PENDING_DELIVERY job_results rows after measuring
  stuck-row volume
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-20T16:27:26Z'
updated_date: '2026-12-24T04:26:54Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1756000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: AIJobProcessor.persistAndPublishResult (services/ai-worker/src/jobs/AIJobProcessor.ts:539-573) writes PENDING_DELIVERY rows to job_results before stream publish inside one swallowing try/catch; bot-client acks every stream entry unconditionally (services/bot-client/src/index.ts:356-383, ResultsListener.ts:207-219); single-job paths forget durable context before Discord send (MessageHandler.ts:241, JobTracker.ts:386-424); and nothing reads PENDING_DELIVERY rows back to redeliver (CleanupJobResults.ts:45-74 deletes DELIVERED only, SingleJobRecovery.ts:35-48 does no state poll). Related visibility task: TASK-824.

What: measure stuck PENDING_DELIVERY rows older than 1 hour first (one query, paired with TASK-824). Publish even when DB insert fails (and upsert), forget single-job context after send instead of before, propagate delivery errors so stream PEL is meaningful, and if stuck-row volume warrants it add a boot/periodic reconciler that redelivers PENDING_DELIVERY rows for tracked contexts.

Acceptance: stuck-row measurement recorded; cheap gap fixes (publish on insert error, forget after send) landed with tests; reconciler built or explicitly recorded as deferred based on measured rate.

Update 2026-12-23 (PR 3060): the ai-worker cleanup is now hourly and also deletes any row 7 days after it was created, delivered or not. So an undelivered row is no longer kept for good, and whatever this task builds has to act inside those 7 days. Measured in prod before that release: 10 undelivered rows, created between 02-11 and 07-24; the first hourly run after 3.2.0 deploys removes them.
<!-- SECTION:DESCRIPTION:END -->
