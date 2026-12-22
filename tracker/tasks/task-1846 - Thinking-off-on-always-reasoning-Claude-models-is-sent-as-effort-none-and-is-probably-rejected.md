---
id: TASK-1846
title: >-
  Thinking off on always-reasoning Claude models is sent as effort none and is
  probably rejected
status: To Do
assignee: []
created_date: '2026-12-22T02:35:12Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1808000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a preset with thinking off on a model that cannot stop reasoning saves with no warning, and the request is probably rejected at send time. If so, the character fails to reply until the preset changes. Found by the Deck session; code and catalog claims re-checked on develop 35af210f3.

Read in code:
- services/ai-worker/src/services/modelFactory/thinkingTranslation.ts:27 maps off to OpenRouter reasoning effort none for every model.
- services/ai-worker/src/services/ModelFactory.ts:225 skips the reasoning params only when supportsReasoning is false.
- services/api-gateway/src/utils/thinkingValidation.ts warns about off only from the z.ai catalog data, so these models save silently.
- BAD_REQUEST is in TRANSIENT_ERROR_CATEGORIES (packages/common-types/src/constants/error.ts:377), and quotaFallback.ts lists it as deliberately not retargetable. So a 400 would be retried unchanged and no other model tried.
- packages/common-types/src/types/ai.ts and ModelCapabilityChecker.ts read supported_parameters only; the reasoning object of the catalog is not ingested.

Read in the public OpenRouter /api/v1/models list on 2026-12-21: reasoning.mandatory is true, and supported_efforts lacks none, for Opus 5.5 and 5.6, Sonnet 5.5 and 5.6, and the Fable and Mythos 5.x entries. Haiku 5.5, Opus 5 and Sonnet 5 accept none.

Probed live on 2026-12-21, anthropic/claude-sonnet-5.5 only: effort none returns HTTP 400 "Reasoning is mandatory for this endpoint and cannot be disabled."; effort low returns 200 with 0 reasoning tokens. The other models are inferred from the catalog flag.

NOT verified: how many presets are affected (needs a read-only, counts-only prod query). If any live preset is affected, raise this to high.

What: count affected presets, then drive the behaviour from the catalog fields mandatory and supported_efforts rather than a list of model names. Cover both the save-time warning and the send path. Check non-Claude models with mandatory true as well. Related: TASK-609 (Done) handled the same shape for GLM-5.3 only.

Decision (Lila, 2026-12-21): do both. Send the lowest effort the model supports, and warn when the preset is saved.

Acceptance: off on a mandatory-reasoning model never sends effort none, with a test pinning it; saving such a preset returns a warning, with a test pinning it.
<!-- SECTION:DESCRIPTION:END -->
