---
id: TASK-1919
title: Give finished reply results in Redis a time limit
status: Done
assignee: []
created_date: '2026-12-23T23:02:14Z'
updated_date: '2026-12-29T13:34:00Z'
labels:
  - area:redis
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1878000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two Redis places keep reply text with no time limit (docs/reference/architecture/turn-stores.md, "Kept by hand"). The job-results stream is trimmed only to about 10,000 entries (services/ai-worker/src/services/RedisService.ts:105). Finished AI jobs are kept until 10 newer completed or 50 newer failed ones arrive (removeOnComplete / removeOnFail in services/api-gateway/src/queue.ts, limits in packages/common-types/src/constants/queue.ts:15-17). On a quiet instance, text the user deleted or purged can stay there for a long time. Found by TASK-1869.

What: trim the stream by age as well as by length, and add an age to the job history options. First check how long a consumer or a restart may still need an entry, and keep the limit above that.

Acceptance:
- Both stores drop an entry after a stated time, also when no new results arrive, or the task says why one cannot.
- Undelivered results are not lost sooner than today.
- Both rows in turn-stores.md change from gap to expires.

Account deletion (added 2026-12-27): neither store is cleared when somebody deletes their account, and the entries hold their message and the context around it. The age limit bounds this; say in turn-stores.md how long that is, or clear a deleted person's entries directly.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Merged in PR #3186 (7ecab06ef, claude-review PASS, CI 27/27 green including cleanupRedisJobResults.integration.test.ts 1/1 on redis:7-alpine). Added 24h AI_REPLY_COMPLETED_RETENTION + JOB_RESULTS_STREAM constants, exact MINID = stream trim on publish, hourly quiet-instance cleanupRedisJobResults sweep in cleanup-job-results, extracted & tested createMainWorker, updated turn-stores.md (both rows gap -> expires) and REDIS_MAINTENANCE.md. Folded #3185(4), #3181(3), #3072(2).
<!-- SECTION:NOTES:END -->
