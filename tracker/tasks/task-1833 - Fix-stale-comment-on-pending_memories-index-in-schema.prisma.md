---
id: TASK-1833
title: Fix stale comment on pending_memories index in schema.prisma
status: To Do
assignee: []
created_date: '2026-12-21T16:04:35Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1795000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the comment on @@index([attempts, createdAt]) in prisma/schema.prisma (grep "For pending memory retry queries") predates M2, which now retries for 7 days and purges at 30.
What: reword the comment to name the retry, stuck-count and expiry queries it backs (buildRetryEligibleWhere, buildStuckWhere, buildExpiredWhere in services/ai-worker/src/jobs/pendingMemoryRetry.ts). Comment only, no migration.
Acceptance: comment names the three queries; prisma validate passes.
Carried from PR 3006 residue.
<!-- SECTION:DESCRIPTION:END -->
