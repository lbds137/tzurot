---
id: TASK-1796
title: >-
  Process ResultsListener deliveries concurrently across channels instead of
  serially
status: Done
assignee:
  - tzurot-b
created_date: '2026-12-20T16:31:16Z'
updated_date: '2026-12-25T08:23:49Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1759000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ResultsListener.processMessages (services/bot-client/src/services/ResultsListener.ts:179-215) awaits each onResult and xack sequentially across all channels and guilds, so one rate-limited Discord send or large voice upload head-of-line blocks unrelated channels.

What: dispatch deliveries concurrently across distinct channels with a bounded concurrency cap while preserving per-channel ordering (already enforced by ResponseOrderingService) and per-message xack after each delivery completes.

Acceptance: a slow delivery in channel A does not block delivery in channel B in unit tests; per-channel ordering and per-message ack semantics remain intact.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3099 (cf9423c24); folded all 4 PR #3094 r4 lows; 6 r1 lows logged in next-pr-lows.md.
<!-- SECTION:NOTES:END -->
