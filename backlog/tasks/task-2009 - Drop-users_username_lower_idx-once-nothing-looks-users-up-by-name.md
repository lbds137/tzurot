---
id: TASK-2009
title: Drop users_username_lower_idx once nothing looks users up by name
status: Done
assignee: []
created_date: '2026-12-28T09:22:32Z'
updated_date: '2027-01-02T06:20:31Z'
field_updated_at:
  status: '2027-01-02T06:20:31.094Z'
  assignee: '2027-01-01T22:56:33.718Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1967000
workflow_history:
  - at: '2027-01-01T22:56:33Z'
    from: In Progress
    status: To Do
  - at: '2027-01-02T06:20:31Z'
    from: To Do
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the index was added for the name lookup that TASK-1978 removes. After that no query uses it.

What: confirm with a search of raw and Prisma queries, then a migration that drops it (additive-safe: the old code only loses speed).

Acceptance: the index is gone in dev and prod, and the drift check is clean.
<!-- SECTION:DESCRIPTION:END -->

## Notes

- Merged in #3205 (2026-12-31, migration `20261231220551_drop_users_username_lower_idx`); applied local + dev, drift check clean. **Stays In Progress until the release premigrates prod** — flip Done when the release lands on `main`.
- Evidence correction (claude-review PASS): the sweep's `lower(username)` grep missed alias-qualified `lower(u.username)` at `services/api-gateway/src/services/accountDeletionFactSweep.ts:84` — checked against the source, not a reader (the join is on the primary key; `lower()` is computed per row as an `IN`-list value, never an indexed predicate). Sweep lesson: SQL-expression greps need alias-qualified variants too.
