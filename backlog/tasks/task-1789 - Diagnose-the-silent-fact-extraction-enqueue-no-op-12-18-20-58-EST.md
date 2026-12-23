---
id: TASK-1789
title: Diagnose the silent fact-extraction enqueue no-op (12-18 20:58 EST)
status: Done
assignee:
  - tzurot
created_date: '2026-12-19T05:29:28Z'
updated_date: '2026-12-20T03:19:48Z'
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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Closed via PR #2968 (5e43ce185 on develop, 2026-12-19). Root cause proven via prod Redis bull:fact-extraction:events: NOT a BullMQ prioritized-state bug and NOT a delayOrEjectBusyJob drop. BullMQ 5.81.6 removeOnComplete: { count: 50, age: 86400 } has no Redis TTL (removeJobsByMaxAge runs lazily inside moveToFinished only when another job finishes). The 10 affected jobIds were ranks 48..36 (<= 50) and < 24h old at the last prior completion (2026-12-18T22:15:00Z), lingered past 24h while the queue was idle, emitted 10 'duplicated' events at 2026-12-19T01:59:44Z (queue.add silently returned a synthetic Job), and were then lazy-evicted 2m32s later at 02:02:16Z when the first materialized job (d2d46bc5) completed — erasing all dedup targets before post-hoc probes ran. Hardened memory:backfill-facts to clean expired completed (24h) and failed (7d) records before enqueueing, pre-check queue.getJob(jobId), report skipped jobIds by state (including prioritized) instead of counting them as enqueued, and documented the lazy-retention behavior in OPS_CLI_REFERENCE.md.
<!-- SECTION:NOTES:END -->
