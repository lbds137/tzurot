---
id: TASK-1728
title: Save-time model validation caps a catalog context_length of 0 to a zero window
status: To Do
assignee: []
created_date: '2026-12-09T16:13:25Z'
updated_date: '2026-12-17T20:10:00Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1699000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/utils/modelValidation.ts validates contextWindowTokens <= computeContextCap(context_length) (packages/common-types/src/utils/contextWindowCap.ts:45), and OpenRouterModelCache.ts:406 passes context_length through unchecked. A catalog entry reporting 0 would cap the window at 0 and reject every positive Context Window value with a misleading "maximum allowed is 0K" message. Same root as TASK-1690 (fixed on the ai-worker read side in the runner-salvage PR); unobserved in prod, since OpenRouter meta-routers report null rather than 0.
What: use the same predicate as the ai-worker side (ModelCapabilityChecker accepts only `Number.isInteger(x) && x > 0`; fractions floor to a zero window and Infinity gives an unbounded cap; PR #2902 review) — ideally one shared helper in common-types for both sides. Normalize a non-positive, fractional or non-finite context_length to unknown at the api-gateway parse boundary (OpenRouterModelCache) or treat it as no cap in validation; add a 0-entry test.
Acceptance: a model whose catalog context_length is 0 saves with a positive context window; red-proofed.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Review leftovers that belong to this task (read against the code 2026-12-17, still open then):
- L005.1 model capability checker: Reword the guard comment to 'zero/negative/non-finite floor to a zero or unbounded window; a fractional count is malformed catalog data'. [ModelCapabilityChecker.ts:133-134 comment 'A non-positive, fractional or non-finite length is unknown too: clampContextWindow would floor it to a zero or unbounded window' still overreaches for fractional values >1 ...]
<!-- SECTION:NOTES:END -->
