---
id: TASK-1981
title: >-
  Dev and prod sync: confirm a deletion wins over a later change to the other
  copy
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T16:46:19Z'
updated_date: '2026-12-29T10:16:52Z'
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
<!-- SECTION:DESCRIPTION:END -->
