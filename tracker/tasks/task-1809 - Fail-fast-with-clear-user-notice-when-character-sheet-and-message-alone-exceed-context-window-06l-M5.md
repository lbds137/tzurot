---
id: TASK-1809
title: >-
  Fail fast with clear user notice when character sheet and message alone exceed
  context window (06l M5)
status: To Do
assignee: []
created_date: '2026-12-20T16:59:11Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1772000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ContentBudgetManager (services/ai-worker/src/services/ContentBudgetManager.ts:98-145,459-505) has no pre-invoke fit check when systemPromptBaseTokens + currentMessageTokens alone exceed the model context cap (contextWindowCap.ts:31-67, contextWindowResolver.ts:46-63,99-118), and apiErrorParser.ts:165-171,395-396,762 maps ERROR_PATTERNS.CONTEXT_WINDOW to ApiErrorCategory.BAD_REQUEST with shouldRetry true, causing 3 identical retries. Owner ruling (2026-12-20, 06l M5): if sheet and message alone do not fit, give the user a clear message right away with no identical retries.

What: detect oversized fixed prompt (sheet + current message) before invoking or on CONTEXT_WINDOW provider error, mark non-retryable (shouldRetry: false) so no identical retries fire, and return a clear user-facing error notice.

Acceptance: unit tests pin that an oversized sheet+message fails fast with a clear user-facing message and 0 identical retries, and CONTEXT_WINDOW errors do not retry.
<!-- SECTION:DESCRIPTION:END -->
