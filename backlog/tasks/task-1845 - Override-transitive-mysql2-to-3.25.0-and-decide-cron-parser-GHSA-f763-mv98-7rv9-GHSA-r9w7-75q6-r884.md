---
id: TASK-1845
title: >-
  Override transitive mysql2 to 3.25.0+ and decide cron-parser
  (GHSA-f763-mv98-7rv9, GHSA-r9w7-75q6-r884)
status: Done
assignee: []
created_date: '2026-12-22T02:22:24Z'
updated_date: '2026-12-22T02:46:23Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1807000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two open Dependabot advisories that Dependabot cannot PR because both packages are transitive.

mysql2 3.24.4 (HIGH 7.4, fixed in 3.25.0) enters only through the prisma CLI package in pnpm-lock.yaml. The bug needs a MySQL server in NO_BACKSLASH_ESCAPES mode; this project uses Postgres.

cron-parser 4.9.0 (MEDIUM 5.3, fixed in 5.10.1) enters only through bullmq 5.81.6, which is runtime. The bug needs a cron string from an untrusted submitter. The patterns found in services/ are literals; confirm that no route accepts one.

What: raise the existing mysql2 override in package.json pnpm.overrides to >=3.25.0 <4.0.0 and refresh the lockfile. For cron-parser, 4.x to 5.x is a major under bullmq 5: either leave it for TASK-410 (BullMQ 6) if that pulls 5.x, or dismiss with evidence.

Acceptance: pnpm ops security:advisories no longer lists mysql2 after the release; the cron-parser disposition is recorded here.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
mysql2: shipped in #3014 (override floor 3.25.0, lockfile resolves 3.27.0); the alert closes when develop next reaches main. cron-parser: left to TASK-410, because bullmq 5 calls the 4.x API and bullmq 6 brings the fixed 5.x. Exposure checked 2026-12-21: the only repeat add in services/ and packages/ is services/ai-worker/src/jobs/scheduledJobSchedule.ts:80, fed by the constant list REPEATABLE_JOB_SCHEDULE, so no route accepts a cron string.

2026-12-25: the "bullmq 5 calls the 4.x API" premise is now probe-verified, not just assumed: cron-parser 5.10.1 (patched floor) and 5.12.0 (latest) both drop the `parseExpression` export bullmq 5.81.6 calls (repeat.js:190, job-scheduler.js:257), so the override alternative is runtime-broken. TASK-1956 (filed 12-25 for the override shape, without citing this task or TASK-1950) is ruled out on that evidence; TASK-410 remains the carrier.
<!-- SECTION:NOTES:END -->
