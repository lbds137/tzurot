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

## Notes

MEASURED 2026-12-09 on prod usage_logs (owner-run read-only aggregate, script docs/local/task-1717-tail.cjs), llm_generation tokens_out, 60 days from 2026-10-10, pre-cap (the cap is unreleased): ALL n=2063 p50=2844 p99=9900 max=14773, over_4096=560 (27%), 3800-4096=88. By model: glm-5.3-flash n=1326 over_4096=504; z-ai/glm-5.3-flash n=420 over=12; glm-5.4 n=177 over=30; openrouter/free n=105 over=8 (p99 7966, max 12307).
Which cap applies (code reading, not runtime-confirmed): every GLM id resolves as reasoning (modelCapabilityPatterns.ts fallback has glm-5; the catalog path reads supported_parameters reasoning), so it gets the 16384 thinking-unset cap, and no measured row exceeds 16384. tokens_out also counts reasoning tokens, so visible length is smaller still. The name regex in reasoningModelUtils.ts (GLM_THINKING matches glm-4.x only) does not decide this, because resolvesAsReasoningModel ORs in the capability answer. Exposed group: ids resolving non-reasoning; in this window that is at most openrouter/free (8/105 over 4096, 7.6%), whose reasoning flag depends on its catalog entry.
Disposition of the pre-cap half: the tail is not material for the cap as built. Remaining: the post-deploy finish_reason length rate after beta.257.
