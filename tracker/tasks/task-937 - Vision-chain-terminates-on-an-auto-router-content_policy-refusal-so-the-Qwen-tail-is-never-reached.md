---
id: TASK-937
title: >-
  Vision chain terminates on an auto-router content_policy refusal, so the Qwen
  tail is never reached
status: Deferred
assignee: []
created_date: '2026-09-12T03:35:00Z'
updated_date: '2026-12-22T19:57:00Z'
labels:
  - area:ai-worker
  - size:S
dependencies: []
priority: medium
ordinal: 70
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner prod report 2026-09-12 (sensitive images still get no description). Log-verified on the current prod ai-worker deployment (about 11.7 h of logs): 67 vision invocations, 51 on z-ai/glm-5.3-flash, 16 on openrouter/auto, ZERO on the qwen/qwen3.5-397b-a17b tail. Two sensitive images at 02:54Z walked glm-flash -> provider_content_refused (advance) -> openrouter/auto -> content_policy -> the loop logged Vision terminate category, image itself rejected, not retrying other tiers; both were negative-cached and two re-asks at 03:00Z and 03:04Z terminated again without any call. Mechanism: VISION_TERMINATE_CATEGORIES (services/ai-worker/src/services/multimodal/visionDescribeGates.ts:72-76) holds CONTENT_POLICY, so a router or provider policy refusal is treated as image-intrinsic; only the z.ai and Alibaba phrasings map to the advancing provider_content_refused (apiErrorParser.ts:135-139). TASK-747 recorded the contrary evidence: lower tiers do describe images an upstream filter refused.
Fix shape (owner ruling 2026-09-12, widened the same day on the owner question "what is the difference between content policy and censored, should both fall through"): VISION_TERMINATE_CATEGORIES shrinks to MEDIA_NOT_FOUND only. content_policy is a provider or router refusing the request (403-shaped policy, safety-filter, moderation, blocked wording); censored is the model answering with its output filtered (the refusal marker in a returned response); both mean this provider would not describe the image and another may, so both advance. Only a missing media URL fails identically on every tier. Keep the per-model negative cache so re-asks skip only the refusing tiers; update the terminate-set doc comment, the subset-invariant test (the excluded members become MODEL_NOT_FOUND, PROVIDER_CONTENT_REFUSED, CONTENT_POLICY and CENSORED) and the fallback-loop matrix (content_policy or censored on a non-terminal tier reaches the next tier; on the last tier the chain exhausts as before, with the terminate placeholder wording still used for those categories). Acceptance: unit tests walk glm refusal -> auto content_policy -> qwen invoked, and the same with censored; the invariant test names the four excluded members; a prod log line after deploy shows a qwen invocation following an openrouter/auto content_policy advance. Follow-on: TASK-899 (a less-filtered tail) stays separate.
Status 2026-09-12: the fix MERGED as PR 2399 (develop 3abdc6ad6); the first two acceptance clauses are met by unit tests (single-hop advances for both categories, the three-hop prod walk) and a real-Redis test where a cached content_policy entry advances to a fresh tier-2 call. Relabelled state:observable: the remaining clause is the prod log line after the beta.223 deploy, which also removes the board entry. Close on that observation.
Watch reading 2026-11-25 (lane B, prod ai-worker logs; not re-read by A): the last clause had no precondition in the retention window. There were 74 openrouter/auto invocations on the 11-20 and 11-22 deploys with zero failures, and zero qwen invocations anywhere. B reports that the current BYOK chain contains neither openrouter/auto nor qwen (qwen is appended only after a router-alias tail, in appendConcreteTerminal), so the closing observation may now be unreachable. If a code read confirms that, this is a candidate obsolete exit for the owner. Stays a watch.
Code read 2026-11-26 (lane B, develop 006526a77): NOT obsolete; the 11-25 note above is wrong on the chain shape. The fix is live: VISION_TERMINATE_CATEGORIES is MEDIA_NOT_FOUND only (visionDescribeGates.ts:79-81). The paid floor setting fallbackVisionModel falls back to openrouter/auto (systemSettingsRegistry.ts:286), composeVisionTiers pushes the floor after the capped tiers (describeImageWithFallback.ts:253), and appendConcreteTerminal (:167) appends qwen/qwen3.5-397b-a17b behind a router-alias tail on every non-guest chain. The BYOK reorder sinkFreeRouteFallbacks (:271) only reorders and never drops a tier. So a non-guest chain whose tail is the auto floor is [primary, stamped..., openrouter/auto, qwen], and the 74 prod auto invocations show the alias is live. Qwen never appeared because auto never failed in the window: the precondition is rare, and the path is still reachable. Exceptions, from the code: guest chains (free floor, no terminal) and a chain whose stamped fallbacks hold the alias mid-chain with a concrete model after it. The prod value of the setting was not read (no ops read command; inferred from the auto invocations). Stays a watch on the same closing observation.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780 (owner ruling 2026-12-18: keep watching; the event line — next openrouter/auto content_policy advance followed by a qwen invocation — rides alongside). Promote only if the signal has fired by then.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-22: priority high to medium. Reason: the fix or diagnostic for this card has already shipped, and only the dated watch above remains, so there is no work to order among the highs. If the watched failure recurs, set it back to high and To Do. (The fleet backlog lint refuses a Deferred card at high.)
<!-- SECTION:NOTES:END -->
