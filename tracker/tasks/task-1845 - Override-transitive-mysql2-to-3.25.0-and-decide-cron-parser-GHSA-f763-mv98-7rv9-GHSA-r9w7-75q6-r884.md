---
id: TASK-1845
title: >-
  Override transitive mysql2 to 3.25.0+ and decide cron-parser
  (GHSA-f763-mv98-7rv9, GHSA-r9w7-75q6-r884)
status: To Do
assignee: []
created_date: '2026-12-22T02:22:24Z'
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
