---
id: TASK-1970
title: Fact extraction hits its 180 s model limit on about a third of calls
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-27T14:25:10Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1928000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: z.ai sends the whole reply at once, so a slow generation looks the same as a dead call. In prod on 2026-12-27, 3 of the first 8 catch-up calls were cut at exactly 180 s while the other 5 took 50 to 160 s. In the live logs read for 12-23 to 12-26 there were 5 cut calls against 9 finished groups. Each cut delays that group 30 minutes and repeats the call.

What: raise EXTRACTION_TIMEOUT_MS in FactExtractionService.ts to just under the 300 s response-header limit of the built-in fetch (undici default). Beyond that a longer wait needs a custom dispatcher or streaming.

Acceptance: a test pins the limit that reaches the model call; the first prod day after release shows a lower share of cut calls, counted from the logs.
<!-- SECTION:DESCRIPTION:END -->
