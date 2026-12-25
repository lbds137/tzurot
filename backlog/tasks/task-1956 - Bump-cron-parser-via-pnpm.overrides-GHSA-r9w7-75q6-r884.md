---
id: TASK-1956
title: Bump cron-parser via pnpm.overrides (GHSA-r9w7-75q6-r884)
status: Ruled Out
assignee: []
created_date: '2026-12-25T09:33:55Z'
updated_date: '2026-12-25T12:55:10Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1914000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: 1 moderate transitive advisory open on the default branch, flagged by GitHub on the 2026-12-25 develop push. cron-parser vulnerable <= 5.10.0, fix >= 5.10.1. Dependabot cannot PR it (transitive-only; pnpm ops security:advisories classifies it Manual override needed), and no dependabot PR exists (checked 12-25 04:50).
What: add a pnpm.overrides entry for cron-parser at the fixed version in the root package.json (match the existing overrides block shape), pnpm install to regenerate the lockfile, verify BullMQ (its consumer) against the bumped transitive via the suite tier, and push. Rides the 3.3.0 release preflight per 05-tooling § Security Advisories.
Acceptance: pnpm ops security:advisories reports 0 open advisories; lockfile shows cron-parser >= 5.10.1.

Ruled out 2026-12-25: the filed shape is runtime-broken, proven by probe before any override edit. BullMQ 5.81.6 calls `cron_parser_1.parseExpression` (dist/cjs/classes/repeat.js:190, job-scheduler.js:257 — its only cron-parser usage). cron-parser 5.x removed that export: probed 5.10.1 (the patched floor) and 5.12.0 (latest) — both export only `CronExpressionParser` and friends, `typeof parseExpression === 'undefined'` in both, while 4.9.0 (positive control) exports it and computed all 39 probe sequences. Under any pnpm.overrides entry >= 5.10.1, the first repeatable-job registration throws `TypeError: ... parseExpression is not a function` — every scheduled job in ai-worker. The task's "verify BullMQ via the suite tier" cannot catch this: verified 12-25, every repeatable-job test fakes the queue and nothing in the suite touches the real parse path (conversation-history's "repeatable" test hits are SQL REPEATABLE READ). This re-discovers the standing disposition TASK-1950 already recorded (and TASK-1845 before it): cron-parser waits for TASK-410 (BullMQ 6, which depends on cron-parser 5.10.7, patched). Exposure unchanged: patterns are constants, never user input (checked 12-21). Advisory stays open until TASK-410 executes.
<!-- SECTION:DESCRIPTION:END -->
