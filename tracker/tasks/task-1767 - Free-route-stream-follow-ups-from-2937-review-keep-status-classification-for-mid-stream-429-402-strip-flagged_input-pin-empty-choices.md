---
id: TASK-1767
title: >-
  Free-route stream follow-ups from #2937 review: keep status classification for
  mid-stream 429/402, strip flagged_input, pin empty choices
status: Done
assignee: []
created_date: '2026-12-14T07:50:49Z'
updated_date: '2026-12-14T13:44:04Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1731000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: #2937 routes every on-spec mid-stream error event (error + choices) to the completion body, so LLMInvoker throws PROVIDER_ERROR_FINISH (always retryable). Before, buildError -> trySurfaceOkErrorBody mapped error.code (400-599) to a real status that parseApiError classified (429 rate limit, 402 credits). A mid-stream 429 or 402 on a free route now loses that handling. Also trySurfaceOkErrorBody deletes error.metadata.flagged_input (verbatim user input); the new completion body skips that function, so the field rides the body in two places. No leak today (extractProviderErrorObject copies message and code only) but the invariant is unpinned on this path.

What: (1) in reassembleEventStream choose the error-only body when error.code maps to a status parseApiError treats specially (at least 429, 402, 401/403), else the completion; decide from parseApiError categories, not a hand list, if a helper exists. (2) strip metadata.flagged_input in buildErrorCompletion and assert it. (3) unit test: error chunk with choices: [] and no prior output takes the buildError shape. (4) fold TASK-1766 (hasOutput ignores reasoning_details) into the same PR. Fix the #2937 PR-body wording "becomes a 503" in the tracker note: the status is error.code when 400-599.

File: services/ai-worker/src/services/modelFactory/openRouterStreamReassembly.ts (395/400 ESLint lines: extract telemetry first).

Acceptance: seam test pins a mid-stream 429 classifying as rate limit; flagged_input absent from the completion body; empty-choices test. Must land before the release that carries #2934 and #2937 (the TASK-1760 data week).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in #2938 (merged 13:42Z 12-14). Review low 2 (message-less classified code) carried in docs/local/next-pr-lows.md.
<!-- SECTION:NOTES:END -->
