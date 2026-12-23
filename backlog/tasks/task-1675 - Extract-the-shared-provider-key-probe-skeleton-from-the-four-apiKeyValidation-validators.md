---
id: TASK-1675
title: >-
  Extract the shared provider key-probe skeleton from the four apiKeyValidation
  validators
status: To Do
assignee: []
created_date: '2026-12-05T17:10:15Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1648000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/utils/apiKeyValidation/{openrouter,mistral,elevenlabs,zaiCoding}.ts each repeat ~30 lines of AbortController/timeout/401-403/!ok/AbortError mapping; a fix like 429 body classification has to land four times.

What: one probe helper owning the skeleton, validators keep only provider-specific parsing. Check the 2-callback ceiling (02-code-standards.md) when prototyping the signature; land after the z.ai 429 task so the classification lands once.

Acceptance: four validators on the helper, existing validator tests green.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
