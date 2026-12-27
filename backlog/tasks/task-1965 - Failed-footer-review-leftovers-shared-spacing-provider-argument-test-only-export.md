---
id: TASK-1965
title: >-
  Failed footer review leftovers: shared spacing, provider argument, test-only
  export
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-27T00:15:52Z'
updated_date: '2026-12-27T01:15:40Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1923000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: four low notes from the PR 3117 review that merged with it.
1. The space between a route name and its reason is written twice: in formatFailedNoticeBody (footerLines.ts) and in the FAILED strip pattern (discord.ts). Put it in FOOTER_FAILED_JOINERS or a shared helper.
2. mergeFallbackFailure (autoPromotionFallback.ts) always records AIProvider.OpenRouter. Correct today, but a later retarget to another route would name the wrong one silently. Take the provider from the call site.
3. attachFallbackFailure is exported only for test fixtures. Build the fixtures with mergeFallbackFailure, or mark the export internal.
4. In autoPromotionFallback.test.ts the test "propagates the ORIGINAL error untouched" pins the UNKNOWN category for an error with no status. Give it status 402 and assert the real category, or drop that assertion.
Acceptance: each of the four is changed as described or declined here with a reason.
<!-- SECTION:DESCRIPTION:END -->
