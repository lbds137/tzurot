---
id: TASK-410
title: Migrate to BullMQ 6 (repeat opts removed; re-verify lock/stall tuning)
status: Done
assignee: []
created_date: '2026-08-03T17:36:00Z'
updated_date: '2026-12-26T23:57:46Z'
labels:
  - area:jobs
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 410000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: dependabot PR #1913 showed bullmq 6.0.2 is a breaking major - JobsOptions no longer has repeat (v6 replaces repeatable jobs with the Job Schedulers API, queue.upsertJobScheduler); ai-worker build/typecheck fail on it. Also #1647 tuned WORKER_LOCK_DURATION/maxStalledCount against bullmq 5.80.2 SOURCE (lock auto-renew cadence, stall semantics) - those invariants must be re-verified against v6 internals before upgrading. bullmq majors are dependabot-ignored until this executes.
Scope addition (2026-08-03): ioredis 6 rides this migration. bullmq 5.x hard-pins ioredis 5.11.1 (a direct ioredis 6 bump dual-installs and type-clashes at the shared-connection seam), while bullmq 6 takes ioredis as a peer (>=5.0.0) - so both majors upgrade in the same PR. Both are ignored twice: dependabot.yml entries AND server-side chat-command ignores on PR #1919 (config alone was inert - dependabot reads dependabot.yml from main, not develop).
Fix shape: read the v6 migration guide; convert repeat-option call sites to job schedulers; bump ioredis to 6.x alongside; re-verify the #1647 lock/stall invariant tests against installed v6 source; remove BOTH dependabot.yml ignore entries AND comment "@dependabot unignore bullmq major version" + "@dependabot unignore ioredis major version" on any open dependabot PR in the same cycle.
Security alert 216 (2026-12-21, moderate): cron-parser up to 5.10.0 can exhaust memory on a crafted cron expression. bullmq 5.81.6 calls the 4.x parseExpression API, so an override to the fixed 5.10.1 is not possible; bullmq 6.9.0 depends on cron-parser 5.10.7, so this migration closes the alert. Not reachable today: the repeat patterns are constants in scheduledJobSchedule.ts, never user input.

Acceptance: bullmq 6 + ioredis 6 in the lockfile, all repeatable jobs registered via schedulers, #1647 invariant tests re-grounded, all four ignores (2 config + 2 server-side) removed, and one NEW test that registers and FIRES a repeatable job against a real Redis (deck 2026-12-25: every current repeatable-job test fakes the queue — verified while probing TASK-1956 — so nothing in the suite exercises the real parse/schedule path; the real-Redis test is what makes this migration's runtime claim checkable). This task is the ONLY fix for the open alert GHSA-r9w7-75q6-r884 (Dependabot alert 216) — it stays the alert's owner until it executes; TASK-1956/TASK-1950 (override shapes) are ruled out on probe evidence above.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-22: also the only fix for GHSA-r9w7-75q6-r884 (cron-parser <= 5.10.0, medium, DoS from an oversized cron string). bullmq 5.81.6 pins cron-parser 4.9.0 and calls parseExpression (dist/cjs/classes/job-scheduler.js, repeat.js), so a pnpm override to 5.x is not safe without testing; bullmq 6.9.0 depends on cron-parser 5.10.7. Not carried in 3.0.0: our cron patterns are constants in services/ai-worker/src/jobs/scheduledJobSchedule.ts, not user input.

2026-12-25: the override alternative is now runtime-PROVEN broken, no longer "untested": cron-parser 5.10.1 (patched floor) and 5.12.0 (latest) both drop the `parseExpression` export bullmq 5.81.6 calls, while 4.9.0 exports it (probe: 13 repo patterns x 3 anchors through both versions; 4.9.0 computed all sequences, 5.x `typeof parseExpression === 'undefined'`). Any pnpm.overrides entry >= 5.10.1 makes the first repeatable-job registration throw. TASK-1956 filed that override shape and is ruled out on this evidence — this migration is the only fix path for the alert, and it is the only route to the acceptance "advisories report 0 open". Migration sub-item found while probing: registration passes no `tz`, and cron-parser 4.9.0 resolves patterns in HOST-local time (on an EST host `10 9 * * *` resolved to 14:10Z; prod is UTC so the "Daily at 09:xx UTC" comments hold only while the host TZ is UTC) — when converting call sites to job schedulers, pin `tz: 'UTC'` explicitly.

2026-12-26, design probes (v5.81.6 and v6.9.2 against a real local Redis):
- One PR is enough. The v6 guide says to convert repeat entries while still on v5, but that is about colon-style keys. Ours are hashes: a v6 worker kept firing and rescheduling a v5 hashed entry. One colon-style key makes v6 getJobSchedulers() throw, which would stop ai-worker at boot. Dev has 13 entries, 13 hashed, 0 colon-style, no other queue has any. v5 keeps reusing a colon-style key it finds, so prod needs its own read-only check first (owner yes).
- Registration: upsertJobScheduler per row with id = job name and tz UTC, THEN removeJobScheduler for every key that is not a schedule name. That also clears the old hashed entries.
- Run times do not move in dev: its daily jobs are already due at 09:10, 09:25, 09:35 and 09:48 UTC.
- In-flight work crosses the upgrade both ways: an abandoned active job, a flow with a failing child, and pause/resume.
- Prod checked 2026-12-26 22:05 UTC (one read, owner yes): 13 entries, 13 hashed, 0 colon-style, no other queue has any; its daily jobs are due at 09:10, 09:25, 09:35 and 09:48 UTC, so run times do not move there either.
- LOST-JOB TRAP: a queue paused by v5, given a job by v6 and resumed by v5 loses that job (reproduced twice; resumed by v6, nothing is lost). So a maintenance window that spans this upgrade ends with `ops maintenance off` from a checkout that has v6.
- ROLLBACK TRAP: a v5 boot after v6 adds a second entry per job, and each job then runs twice. A rollback must clear the schedulers of the scheduled-jobs queue first. Goes in the deploy notes.
- ioredis 6 defaults to RESP3: pin protocol 2 in the shared config in this PR and check the live connections with CLIENT INFO; moving to RESP3 is a separate decision.

2026-12-26, shipped in PR 3116 and seen on dev: boot removed the 13 old hashed entries and left 13 schedulers, one per job, tz UTC, with the daily jobs still due at 09:10, 09:25, 09:35 and 09:48 UTC. process-pending-memories (23:50), cleanup-stuck-exports (23:52), roster-blurb-sweep (23:54) and recent-days-digest-sweep (23:56 UTC) each ran once and completed. Both dependabot.yml ignores are gone and dependabot confirmed both chat ignores lifted. Alert 216 closes when this reaches main. Both traps above are in the release plan deploy notes. Review leftovers: TASK-1964.
<!-- SECTION:NOTES:END -->
