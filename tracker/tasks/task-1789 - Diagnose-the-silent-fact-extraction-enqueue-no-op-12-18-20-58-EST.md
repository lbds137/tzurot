---
id: TASK-1789
title: Diagnose the silent fact-extraction enqueue no-op (12-18 20:58 EST)
status: To Do
assignee: []
created_date: '2026-12-19T05:29:28Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1752000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: 10 of 17 queue.add calls with deterministic jobIds materialized nothing - no job record in any state, no error, no dedup target, retention eviction ruled out by probe; the same script shape worked on immediate retry (approved re-run 12-19 00:04 EST: 11 of 11 materialized). Cause undetermined.
What: Saturday diagnostic if she wants it - grep the worker and its BullMQ version for prioritized-state interactions; probe queue.add return values on a dev Redis; check the provider-busy batch-delay path for a window where adds are dropped.
Promote when: Lila asks for the diagnostic.
<!-- SECTION:DESCRIPTION:END -->
