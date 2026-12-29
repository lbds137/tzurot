---
id: TASK-1981
title: >-
  Dev and prod sync: confirm a deletion wins over a later change to the other
  copy
status: Done
assignee: []
created_date: '2026-12-27T16:46:19Z'
updated_date: '2026-12-29T11:07:09Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1939000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the sync compares the deletion time with updated_at, so a later write to the other copy might bring a deleted row back. Not confirmed that anything makes such a write.

What: look for a real writer first; if there is one, compare with created_at instead.

Finding (2026-12-28, read from code, not run): most background writers leave updated_at alone, but four do not: factGroupCommit (forced re-extraction), factSupersessionWrite, the first-use stamp in usageLogging, and reHome. So the case is possible, though not observed. Using created_at everywhere is not safe, because a row re-created under the same id can keep an older created_at (message time, imports). Next: per table, either stop those writers bumping updated_at, or compare created_at only where re-creation always stamps the current time.

Acceptance: the finding is written here, with a test if the code changes.

Resolution (2026-12-29, PR #3184, `dd0a50307`): tombstone comparison now defaults to `createdAt` via `resolveTombstoneTimestampColumn` (with `tombstoneSaysDelete` moved to `syncTombstoneUtils.ts` and `syncColumnResolver.ts` validating both LWW and tombstone timestamp columns), covered by unit and PGLite component tests plus red-first canaries. Only `conversation_history` and `memories` opt into `tombstoneCompareField: 'updatedAt'` because imports/backfills under deterministic PKs can insert a backdated `created_at`; those two tables therefore remain exposed to revival by a peer `updated_at` bump after a hard delete.
<!-- SECTION:DESCRIPTION:END -->
