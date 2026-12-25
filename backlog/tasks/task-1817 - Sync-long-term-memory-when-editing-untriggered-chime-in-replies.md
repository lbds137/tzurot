---
id: TASK-1817
title: Sync long-term memory when editing untriggered chime-in replies
status: Done
assignee: []
created_date: '2026-12-20T18:32:22Z'
updated_date: '2026-12-25T05:15:45Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1780000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Edit Response plans no memory sync when findImmediateTriggerRow returns null (e.g. a personal weigh-in/chime-in whose memory stores empty messageIds), leaving the old reply text in long-term memory while reporting success.

What: fall back to the exact-text memory match used by rerollMemoryPlan.ts (planUntriggered) in historyEditMemory.ts when no immediate trigger row exists. Coordinate with TASK-1586.

Acceptance: tests confirm editing a personal untriggered reply rewrites its memory (or refuses when locked/unmatchable).
<!-- SECTION:DESCRIPTION:END -->
