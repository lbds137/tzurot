---
id: TASK-1842
title: Transient release-DM retry can delete a newer release note and send older ones
status: Done
assignee: []
created_date: '2026-12-22T01:01:10Z'
updated_date: '2026-12-28T07:24:37Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1804000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: resolvePreviousDms (services/api-gateway/src/services/releaseBroadcast.ts) returns the newest standing DM from any OTHER release, not only from older ones. The hourly failed_transient retry re-opens rows for up to 24h, so if a newer release is announced and delivered in between, the retry deletes the newer DM and sends the older notes. Found by code reading while reviewing PR 3007; not reproduced at runtime. PR 3007 guards only its own bot-level pass.

What: give reopenTransientFailures the same guard as reopenBotLevelFailures (skip a row whose user has a delivery row for a newer release), and check whether the crash-recovery path (sweepIncompleteBroadcasts with pending rows) needs it too.

Acceptance: a PGLite test with two releases inside the window shows the older failed_transient row is not re-opened when the user has a newer delivery row, and still is when they do not.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Landed in PR #3156 (56ce1d4f1).
<!-- SECTION:NOTES:END -->
