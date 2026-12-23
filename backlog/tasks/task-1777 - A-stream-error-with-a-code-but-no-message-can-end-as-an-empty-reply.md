---
id: TASK-1777
title: A stream error with a code but no message can end as an empty reply
status: Done
assignee:
  - tzurot
created_date: '2026-12-17T20:10:00Z'
updated_date: '2026-12-20T03:52:33Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1741000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the user would see an empty reply instead of an error or a retry. Found by reading the code on 2026-12-17; not reproduced at runtime.

openRouterStreamReassembly.ts:85-92: keepsStatusClassification checks only that `code` is a number, while OpenRouterFetch.ts:529 trySurfaceOkErrorBody returns null for a body without a message. So a code-429 event with no message can come out as an empty 200.

Fix: require a string message in keepsStatusClassification (or give the surfacing path a default message), and add a unit test with a code and no message that fails before the fix.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Closed via PR #2969 (e7fa930b7 on develop, 2026-12-19, round-1 PASS, 27/27 CI green, 100% patch coverage). Fixed trySurfaceOkErrorBody in OpenRouterFetch.ts to accept HTTP 400-599 integer error.code even without a string message (populating a default 'OpenRouter error (status N)' message while still stripping flagged_input), covering mid-stream classified errors (429), mid-stream no-output errors (502), and non-streamed 200 code-only error bodies. Pinned with unit tests (OpenRouterFetch.test.ts) and real-chain seam tests (openRouterStreamReassembly.seam.test.ts).
<!-- SECTION:NOTES:END -->
