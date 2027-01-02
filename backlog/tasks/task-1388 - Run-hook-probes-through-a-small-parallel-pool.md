---
id: TASK-1388
title: Run hook probes through a small parallel pool
status: Done
assignee: []
created_date: '2026-11-10T14:23:00Z'
updated_date: '2027-01-02T11:42:27Z'
field_updated_at:
  status: '2027-01-02T11:42:27.327Z'
  assignee: '2027-01-02T11:42:27.327Z'
  content: '2027-01-02T11:42:27.327Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1371000
workflow_history:
  - at: '2027-01-02T11:42:27Z'
    from: In Progress
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: guard:hook-probes runs 17 probes sequentially (packages/tooling/src/dev/check-hook-probes.ts:309 loop, :220 execFileSync); the CI step is 88 s median on the lint critical path, and the same command runs in every pnpm quality.
What: async pool of 3-4; verify each probe isolates its temp state (mktemp) first.
Saving (estimate): 40-55 s per CI run and per local quality run (Fable perf review 2026-11-10, item P3).
Acceptance: same pass/fail output; measured step time before/after in the PR.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Merged PR #3232 (4ab383455): bounded parallel pool (DEFAULT_PROBE_CONCURRENCY=4), measured CI 58s (21 probes) and local 3m48s/3m40s vs 11m05s sequential (~2.9-3.0x faster); claude-review PASS bc442f200.
<!-- SECTION:NOTES:END -->
