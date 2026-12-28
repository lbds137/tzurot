---
id: TASK-1669
title: >-
  RAG path resolves vision auth on every generateResponse, burning the daily
  VisionFallbackQuota on text-only turns
status: Done
assignee: []
created_date: '2026-12-05T17:07:47Z'
updated_date: '2026-12-28T17:31:58Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1642000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ConversationalRAGService.ts:152 calls resolveRagVisionAuth unconditionally (and duplicateRetry can call generateResponse up to 3 times). For an authenticated z.ai-coding BYOK user with no OpenRouter key and an OpenRouter vision model, each call reaches resolveBroadFreeFallback, which INCRs vision-fallback:<userId>:<day> (visionAuthResolver.ts:394, 767-771). Text-only chat exhausts VISION_SYSTEM_FALLBACK_DAILY_LIMIT (100) with zero images described, after which the cross-provider fallback in the sibling ragVisionAuth task becomes reachable.

What: resolve or consume lazily, only when a system-key vision call is about to run (consume inside the per-image walk).

Acceptance: a text-only turn leaves the counter unchanged; an image turn consumes once per image.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
