---
id: TASK-2002
title: >-
  Fact extraction skips a batch when the provider connection drops, instead of
  retrying later
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-28T00:45:37Z'
updated_date: '2026-12-28T01:59:24Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1960000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a dropped provider connection makes extraction skip the batch. The episodes stay unstamped, so only a later backfill picks them up. Seen in the TASK-2001 eval: the socket closed after 60 s with no response headers. None in the production ai-worker logs from 2026-12-27 22:57 to 2026-12-28 00:44 UTC (70 responses, slowest 135 s), but TASK-1985 makes extraction answers longer, so the exposure grows.

What: two gaps. (1) `parseApiError` (services/ai-worker/src/utils/apiErrorParser.ts:635) looks for a code on the outer error only, so an `APIConnectionError` wrapping "fetch failed" wrapping UND_ERR_SOCKET comes back as category unknown (probed with the real classes). `isTransientNetworkError` in common-types already walks the cause chain. (2) `BUSY_CATEGORIES` (services/ai-worker/src/services/extraction/FactExtractionService.ts:133) has no NETWORK, so a correct category would still skip. Before changing the shared parser, check its other callers: retry behaviour and the message users see both depend on the category.

Acceptance: a test with the nested error shape gets category network; an extraction batch that hits it is delayed and requeued with its budget unit refunded; the busy-cycle cap still bounds a permanent outage.
<!-- SECTION:DESCRIPTION:END -->
