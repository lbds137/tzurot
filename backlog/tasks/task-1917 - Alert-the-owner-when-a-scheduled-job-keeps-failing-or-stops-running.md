---
id: TASK-1917
title: Alert the owner when a scheduled job keeps failing or stops running
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-23T20:34:35Z'
updated_date: '2026-12-23T21:43:24Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1876000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the ai-worker scheduled worker only logs a failure (services/ai-worker/src/index.ts:248), and registerRepeatableJobs passes no retry option. A cleanup or sweep that breaks looks the same as one with nothing to do, so the 30-day conversation cleanup or the pending-memory sweep could stop and nobody would be told.

What: record the last success of each row in REPEATABLE_JOB_SCHEDULE in Redis. Send an owner alert when a job fails twice in a row, or has not succeeded within twice its interval. Reuse createOwnerAlertPublisher (services/ai-worker/src/jobs/ownerAlertPublisher.ts), already wired into the scheduled worker.

Settle first:
- The overdue check cannot live only on the worker it watches: if that worker is stopped, nothing runs the check. Pick a second process or a startup check.
- The retention run tick in bot-client (RetentionRunScheduler) has the same gap for a tick that throws; include it.
- A job with no recorded success yet (new job, empty Redis) must not alert at once.
- Handlers that catch their own error and return look like a success; list them.

Acceptance: tests show one alert after two failures in a row, none after a single failure followed by a success, one for an overdue job, and no repeat of the same alert on every tick.
<!-- SECTION:DESCRIPTION:END -->
