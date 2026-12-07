---
id: TASK-1667
title: >-
  RAG vision auth fallback sends the main-provider key to the vision provider
  (cross-provider key exposure)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-05T17:06:53Z'
updated_date: '2026-12-07T00:32:44Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1640000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/ai-worker/src/services/multimodal/ragVisionAuth.ts:84-95 degrades BOTH the fail-fast branch and the catch branch to { userApiKey: mainApiKey } with no visionProvider/model. enrichRagHistory then takes the legacy describeImage path, which derives the provider from the OpenRouter vision model and sends the main key (a user z.ai BYOK key, or the owner coding-plan key for a piggyback guest) as a Bearer token to openrouter.ai. The file header (lines 17-20) bounds this to no-system-fallback-key configs; the daily VisionFallbackQuota cap (visionAuthResolver.ts:394 failFast on tryConsume false) also reaches it.

What: on fail-fast or throw, never hand a key to a provider other than the one it belongs to — skip vision (placeholder description) or pin the call to the main provider.

Acceptance: a test where main=zai-coding, vision model on OpenRouter, quota exhausted asserts no key crosses providers; header comment corrected. Related: TASK-785, TASK-35.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
