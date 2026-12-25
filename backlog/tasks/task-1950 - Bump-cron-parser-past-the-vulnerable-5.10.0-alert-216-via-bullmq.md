---
id: TASK-1950
title: Bump cron-parser past the vulnerable 5.10.0 (alert 216, via bullmq)
status: Ruled Out
assignee: []
created_date: '2026-12-25T01:37:14Z'
updated_date: '2026-12-25T01:38:21Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1908000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot alert 216 (medium, GHSA-r9w7-75q6-r884): unbounded cron field expansion in CronExpressionParser.parse() heap-exhausts. Fixed in 5.10.1; vulnerable range <= 5.10.0. The lockfile holds cron-parser 4.9.0 through bullmq 5.81.6, a direct dependency of ai-worker, api-gateway, bot-client and tooling (pnpm -r why cron-parser). Dependabot opens no PR for it: the fix crosses a major for a transitive pnpm lockfile dep, so it is ours - same shape as the domutils override in TASK-1903.
What: check whether a newer bullmq asks for cron-parser 5.10.1 or later itself (pnpm view bullmq version and its cron-parser range); if yes bump bullmq, else add a pnpm override forcing cron-parser >= 5.10.1. Exercise the repeatable-job cron parse in dev and run the affected suites before the PR.
Acceptance: alert 216 reads as fixed on the default branch, or the task records why it stays open.

Ruled out 2026-12-25: duplicate of a recorded disposition. TASK-1845 (Done) already decided cron-parser: it waits for TASK-410 (BullMQ 6, which brings the fixed 5.x), because bullmq 5 calls the 4.x API and a pnpm override forcing 5.x would break it. Exposure was checked 2026-12-21: the only repeatable-job cron string is the constant REPEATABLE_JOB_SCHEDULE list at services/ai-worker/src/jobs/scheduledJobSchedule.ts:80, so no route accepts an untrusted cron string. This task filed the override shape that the recorded reason excludes, so it exits here; the carrier is TASK-410.
<!-- SECTION:DESCRIPTION:END -->
