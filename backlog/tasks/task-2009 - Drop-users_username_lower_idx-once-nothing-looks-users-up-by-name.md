---
id: TASK-2009
title: Drop users_username_lower_idx once nothing looks users up by name
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-28T09:22:32Z'
updated_date: '2026-12-31T22:05:50Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1967000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the index was added for the name lookup that TASK-1978 removes. After that no query uses it.

What: confirm with a search of raw and Prisma queries, then a migration that drops it (additive-safe: the old code only loses speed).

Acceptance: the index is gone in dev and prod, and the drift check is clean.
<!-- SECTION:DESCRIPTION:END -->
