---
id: TASK-2029
title: >-
  Tracker CLI: task create crashes (Maximum call stack size exceeded)
status: Merged
assignee: []
created_date: '2026-12-31T17:45:36Z'
updated_date: '2027-01-01T05:30:00Z'
labels:
  - area:tooling
  - size:S
dependencies: []
merged_into: TASK-2038
priority: low
ordinal: 1986000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: `pnpm tracker task create` (backlog 1.57.4) crashes with "Maximum call stack size exceeded" even on a minimal probe; hand-written card files are the workaround (verified via `pnpm ops backlog`). Filed 12-31 per Deck after their triage.

Deck's triage (12-31, scratch copies): a backlog folder alone creates cards fine; a clone with this repo's local + remote branches and origin pointed at the local folder creates fine (twice, once with the exact probe command); the same clone with origin set to the real GitHub address produced no result (killed by a 55 s timeout). Open suspect: the step that talks to the real remote — `backlog.config.yml` has `remote_operations: true` and `check_active_branches: true`. NOT confirmed.

What: probe `remote_operations: false` in a scratch clone, then in the real folder; then bisect the config flags. Fix or surface a clean error.

Acceptance: task create works from the real folder, or the failure mode is identified with a clean error and the config documented.

Merged into TASK-2038 (2027-01-01, same seam — this card's triage carried there).
<!-- SECTION:DESCRIPTION:END -->
