---
id: TASK-1963
title: Decide whether to move Redis connections from RESP2 to RESP3
status: To Do
assignee: []
created_date: '2026-12-26T22:46:34Z'
labels:
  - area:redis
  - size:M
  - state:dependent
dependencies: []
priority: low
ordinal: 1921000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ioredis 6 defaults to RESP3, and TASK-410 pinned every connection to RESP2 so the upgrade changed one thing at a time. The pin is REDIS_CONNECTION.PROTOCOL in packages/common-types/src/constants/timing.ts, plus one literal in packages/test-utils/src/setup-pglite.ts.
What: list which reply shapes change under RESP3 for the commands this repo sends raw (streams in ResultsListener, hashes, sorted sets with scores, pub/sub), check whether BullMQ 6 gains anything from it, then either move or record why RESP2 stays.
Acceptance: the pin is removed with the raw-command call sites tested on real Redis, or this card records the reason to keep it.
<!-- SECTION:DESCRIPTION:END -->
