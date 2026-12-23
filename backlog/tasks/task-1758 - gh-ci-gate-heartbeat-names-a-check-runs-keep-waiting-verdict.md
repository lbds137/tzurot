---
id: TASK-1758
title: gh:ci-gate heartbeat names a check-runs keep-waiting verdict
status: To Do
assignee: []
created_date: '2026-12-14T01:59:26Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1723000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried from #2923 review; not taken by the TASK-780 pickup PR. When the check-runs cross-check returns keep-waiting, the 10-min heartbeat (`describeWaitState`, packages/tooling/src/gh/ci-gate.ts) still reads like a plain wait, so a watcher cannot tell the review-missing grace is being held open by the check-runs view.

What: make the heartbeat line say the check-runs view is what keeps the gate waiting, with a unit test.

Acceptance: heartbeat after a keep-waiting verdict names it; test covers it.
<!-- SECTION:DESCRIPTION:END -->
