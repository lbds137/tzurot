---
id: TASK-1765
title: >-
  Free-route stream telemetry fixes before the data week: mid-stream error path,
  cancel logging, summary-only reasoning progress
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-14T07:05:28Z'
updated_date: '2026-12-14T07:21:54Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1729000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: claude-review on #2934 (TASK-1760 r1, log-only free-route streaming). The week of prod logs that sets the follow-up cut thresholds starts at the release that carries #2934, so these should land BEFORE that release cut.

What (services/ai-worker/src/services/modelFactory/openRouterStreamReassembly.ts):
1. A mid-stream error event: buildError drops choices, so the body becomes {error} and trySurfaceOkErrorBody turns it into a 503 status. The non-streamed shape (200 + finish_reason error + partial content) instead throws LlmResponseError(PROVIDER_ERROR_FINISH) via LLMInvoker.ts ~590-614, with providerErrorDetail. Either keep choices with finish_reason error so the existing ladder handles it, or prove both classify the same in generationFailureResult.ts and caveat the mode-contract row.
2. cancel() on the synthesized body emits no telemetry line; report a cancelled outcome there.
3. mergeDetail counts only fragment.text as progress; count reasoning.summary text too (with a test), else summary-only models inflate maxProgressGapMs.

Acceptance: each of the three has a test that goes red on the old behaviour; the error-event row in the mode contract names its pinning test.
<!-- SECTION:DESCRIPTION:END -->
