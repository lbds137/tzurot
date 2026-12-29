---
id: TASK-1983
title: >-
  Log and voice-engine hygiene: ids instead of names, cleaned error text, early
  size limits
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T16:48:42Z'
updated_date: '2026-12-29T11:18:47Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1941000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: small consistency items from a read of the code.

What: log an author id in LinkExtractor; run provider error text through sanitizeLogMessage in recordError; check upload size before reading the whole body in the voice engine; give failed reply jobs in Redis an age limit (see TASK-1919).

Review low from PR #3139, optional: a non-200, short-segment case in the `createRequestLogger export download token` test.

Review lows from PR #3140 (TASK-1942): write the live key and the ended marker in one `MULTI` inside `MemoryModeSessionManager.enable`, and update the `setex` assertions in its tests; `resolveTurnMode` in `turnModeResolver.ts` has no production caller left, so point its tests at `resolveTurnModeWithEnded` or delete it, and optionally cover the `personalityId === 'all'` branch; note in `modeEndedClaims.ts` that the rendered line can be stale when the same mode is turned back on before the reply is delivered.

Acceptance: a test per item.
<!-- SECTION:DESCRIPTION:END -->
