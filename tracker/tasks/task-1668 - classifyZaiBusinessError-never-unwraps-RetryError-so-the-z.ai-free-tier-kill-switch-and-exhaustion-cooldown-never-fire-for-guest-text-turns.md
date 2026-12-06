---
id: TASK-1668
title: >-
  classifyZaiBusinessError never unwraps RetryError, so the z.ai free-tier kill
  switch and exhaustion cooldown never fire for guest text turns
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-05T17:07:23Z'
updated_date: '2026-12-06T12:31:49Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1641000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/ai-worker/src/services/zaiBusinessCodes.ts:48-50 regexes only the top-level error.message. LLMInvoker wraps every provider failure in RetryError (retry.ts:176, :338; LLMInvoker.ts:347), and quotaFallbackRunner passes the wrapper to onZaiFreeTierFailure unchanged (quotaFallbackRunner.ts:81, :163), so the "code": 1308/1113 body lives only in .lastError and the classifier returns null.

What: unwrap RetryError.lastError and the .cause chain before matching, as classifyQuotaFailure already does (quotaFallback.ts:584).

Acceptance: a seam test feeds a RetryError wrapping a 1308 body through zaiFreeTierFailureReactor and asserts the cooldown is set (and 1113 sets the kill switch); test proven red before the fix. Related: TASK-1662.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->

## Review finding 2026-12-06 (code-reading; SDK source read, not runtime-confirmed)

Unwrapping alone is not enough. A real z.ai failure is an openai SDK APIError that LangChain rethrows as the same object (@langchain/openai utils/client.js:24). The SDK's makeMessage builds the message as "<status> <error.message text>" whenever the body carries error.message, and the business code sits only on err.code / err.error.code (openai core/error.js:16-27). The message regex therefore probably never matched in production, before or after the unwrap. Fix round: read .code, then .error.code, then the message; skip past unclassified codes instead of letting them shadow an inner one; bound the walk by hops. The exact z.ai wire framing remains unverified, so a prod log of a real 1308/1113 body would confirm it.
