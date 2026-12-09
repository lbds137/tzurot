---
id: TASK-1717
title: >-
  Measure the length finish-reason tail under the 4096 default chat max_tokens
  cap
status: To Do
assignee: []
created_date: '2026-12-09T01:04:43Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1689000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 round-5 review finding 1 (user-visible). getEffectiveMaxTokens now defaults non-reasoning chat models with no explicit maxTokens to AI_DEFAULTS.MAX_TOKENS (4096), and reasoning models with thinking unset to 16384, for every user, not only low-balance ones. Long-form personas may now stop at about 4k tokens with finish_reason length. The 619-token p50 supported the 1024 floor; it says nothing about the tail.
What: count prod llm_generation outputs above 4096 tokens before the cap shipped, and watch the length finish-reason rate after deploy.
Acceptance: the measured tail and the post-deploy length rate are recorded here; if the tail is material, raise the default or make it per-persona, as an owner decision.
<!-- SECTION:DESCRIPTION:END -->
