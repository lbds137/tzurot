---
id: TASK-1522
title: Vision chain has no tier that survives a z.ai capacity outage plus a burst
status: Done
assignee: []
created_date: '2026-11-24T01:41:00Z'
updated_date: '2026-12-14T04:45:44Z'
labels:
  - area:ai-worker
  - size:M
  - state:observable
dependencies: []
priority: high
ordinal: 1520000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: on 2026-11-24 01:36 UTC all 14 images in one message got placeholders. Prod ai-worker logs show every chain as tiers=["z-ai/glm-5.4","z-ai/glm-5.3-flash","google/gemma-4-31b-it:free"], each tier failing rate_limit within about 1 s. The first two tiers share one z.ai capacity pool (code 1305 overloaded), and the free gemma floor 429s when 14 attachments hit it in parallel. The chat path recovered because its fallback went to OpenRouter glm-5.3-flash, a paid route outside the z.ai pool.

What: (1) the composed vision chain should include at least one tier outside the primary provider capacity pool, e.g. a paid OpenRouter vision route when the user has BYOK, before the free floor; (2) consider limiting per-message vision concurrency or backing off once on a capacity 429 so a burst does not exhaust the free floor; (3) check whether tiers that resolve to the same provider should count toward MAX_VISION_FALLBACK_TIERS (describeImageWithFallback.ts composeVisionTiers).

Acceptance: a z.ai capacity outage with a 10+ image message still yields descriptions for a BYOK user, pinned by a test in visionFallbackChain.test.ts.

Recurrence 2026-11-24/25, read by lane B from prod ai-worker logs (`railway logs --filter vision`; not re-read by A): "Vision fallback chain exhausted" ×33 on deploy d2365964 (11-24 19:47Z ×9, 20:00Z ×3, 21:28Z ×11, 21:58Z ×4, 11-25 00:39Z ×5, 01:15Z ×1), plus ×38 on deploy 8e5f7612 (01:36Z ×14, 01:56Z ×24). Same tiers every time, lastAttempt category rate_limit, all three tiers failing within about 1 s, in per-minute bursts (B infers multi-image messages from the timing; this is not attributed per message). Raised medium → high: user-visible placeholders recur daily.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Merged 11-25 as PR 2809 (d938603), ships in beta.251. Watch: after the beta.251 deploy, a prod log of an image walk past the z.ai tiers reaching the floor (openrouter/auto on a user key, or gemma free) instead of a placeholder; close on that observation.

Watch reading 2026-12-14 (prod ai-worker, `railway logs <deploy> -f '"chain exhausted"'` across 9 deploys 11-24..12-14):
- "Vision fallback chain exhausted" per deploy: d2365964 (pre-fix) 65; then 84538593 6, 9d9c497b 0, aefe540e 0, 3429dc4c 6, d6f5b829 7, 180c5e7d 0, 19907ef3 1, b3def3ff (live) 0.
- Walk past z.ai observed: 3429dc4c 11-30 17:27, attachment 1576952338550226984 walked z-ai/glm-5.3-flash, openrouter/auto, qwen, gemma free. It still exhausted, but openrouter/auto and qwen failed `quota_exceeded` (the user key had no credit) and gemma free 429'd. That is a dry user key, not the z.ai capacity pool this task is about.
- 19907ef3 (12-10..12-13): several attachments advanced past both z-ai tiers on rate_limit (e.g. 1580221552593477732), and the deploy has only 1 exhaustion, on the free chain (glm-5.3-flash, openrouter/free). That those walks were served by a later tier is INFERRED from the missing exhaustion line; the loop logs no success line (filed as TASK-1762).
- Remaining exhaustions are free-user chains (glm-5.3-flash, gemma free, openrouter/free) in bursts, outside this task's BYOK acceptance.

Closed 2026-12-14 on Lila's ruling after the watch reading above: exhaustions dropped to 0-7 per deploy (live 0); the remaining paid-key failure was a dry user key. Direct served-by-tier evidence follows with TASK-1762.
<!-- SECTION:NOTES:END -->
