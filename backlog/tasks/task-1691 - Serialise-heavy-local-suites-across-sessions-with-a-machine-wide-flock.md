---
id: TASK-1691
title: Serialise heavy local suites across sessions with a machine-wide flock
status: To Do
assignee: []
created_date: '2026-12-06T14:56:49Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1664000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two sessions pushing at once still overlap their heavy steps. The resource profile caps one run (TASK-1553), but nothing stops a second session starting its own capped run beside it. Measured 11-10: 4 pre-push failures in 7 days; one push took 3m47s clean vs 8m57s and 22m45s failed under another session load. Split out of TASK-829.

What: wrap the heavy steps (pre-push test and quality steps, pnpm quality, pnpm test) in flock on one machine-wide lock file, ideally inside resource/exec.ts so every wrapped command takes it. Does not help when the load comes from another project.

Acceptance: two concurrent wrapped heavy runs on the Deck serialise (the second waits, and says it is waiting), with a test for the lock path.
<!-- SECTION:DESCRIPTION:END -->
