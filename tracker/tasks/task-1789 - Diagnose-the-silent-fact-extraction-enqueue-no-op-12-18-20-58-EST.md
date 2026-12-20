---
id: TASK-1789
title: Diagnose the silent fact-extraction enqueue no-op (12-18 20:58 EST)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-19T05:29:28Z'
updated_date: '2026-12-20T02:49:25Z'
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
What: grep the worker and its BullMQ version for prioritized-state interactions; probe queue.add return values on a dev Redis; check the provider-busy batch-delay path for a window where adds are dropped.
Trigger: the FIRST diagnostic unit after the agy reset Sat 2026-12-19 17:51 EST — not gated on Lila asking (Deck 12-19: 10 production enqueues vanished while the script printed success). Lila can override at the 00:55 report.
<!-- SECTION:DESCRIPTION:END -->
