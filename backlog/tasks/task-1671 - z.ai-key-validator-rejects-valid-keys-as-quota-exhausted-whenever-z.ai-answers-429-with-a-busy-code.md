---
id: TASK-1671
title: >-
  z.ai key validator rejects valid keys as quota exhausted whenever z.ai answers
  429 with a busy code
status: Done
assignee: []
created_date: '2026-12-05T17:08:36Z'
updated_date: '2026-12-27T15:14:32Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1644000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/utils/apiKeyValidation/zaiCoding.ts:45-51 maps every HTTP 429 to QUOTA_EXCEEDED without reading the body. z.ai sends 429 with transient busy codes (1302/1305/1313, zaiBusinessCodes.ts), so /wallet/set refuses to store a valid key with a 402 plan-exhausted message and /wallet/test reports valid:false. User-visible.

What: classify the 429 body with classifyZaiBusinessError: busy maps to a retryable/UNKNOWN result, window-exhausted to QUOTA_EXCEEDED, account-problem (1113/1309) to its own message.

Acceptance: validator tests for one code per class.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3131 (460dc62d4). Extracted classifyZaiBusinessError to common-types, classified z.ai 429 business codes in key validation, and rendered approved ACCOUNT_PROBLEM warning verbatim on /test and /set. Unfixed R3 lows logged on TASK-1774.
<!-- SECTION:NOTES:END -->
