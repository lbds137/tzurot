---
id: TASK-1970
title: Fact extraction hits its 180 s model limit on about a third of calls
status: Done
assignee: []
created_date: '2026-12-27T14:25:10Z'
updated_date: '2026-12-31T17:01:28Z'
labels:
  - area:ai-worker
  - size:S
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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Merged to develop as PR #3134 on 2026-12-27; not in production until the next release. Built-in fetch gave up on headers at 305 s in a local probe (UND_ERR_HEADERS_TIMEOUT), so 290 s is close to the most this call shape allows. First 3 retries of cut groups: 2 finished, 1 was cut again. Released in 3.5.1.

Deferred trigger: after:2026-12-31. Compare the share of cut calls again then; close if it is still clearly lower.

First look, 2026-12-28 (prod ai-worker logs, by deployment): with the 180 s limit 9 timeouts against 12 finished groups; since 3.5.1 went live (16:27 UTC on 12-27) 0 timeouts against 3 finished groups. Three calls are too few to call it: at the old rate they would all finish about one time in five.

Closed Done 2026-12-31 — deferred trigger met (Deck's prod ai-worker log read): 9 timeouts (category timeout) on 12-27 before the 3.5.1 deploy at 16:27 UTC; 0 since then through 12-31 16:50 UTC, against 16 "Extraction group complete" since. Clearly lower; the 180→290 s raise held.
<!-- SECTION:NOTES:END -->
