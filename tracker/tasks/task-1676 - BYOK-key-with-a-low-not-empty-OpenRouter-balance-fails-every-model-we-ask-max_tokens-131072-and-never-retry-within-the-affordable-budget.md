---
id: TASK-1676
title: >-
  BYOK key with a low (not empty) OpenRouter balance fails every model: we ask
  max_tokens 131072 and never retry within the affordable budget
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T09:48:00Z'
updated_date: '2026-12-07T02:37:05Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1649000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: prod (ai-worker logs 2026-12-05 20:17-20:20Z, refs mxaut6aa808, mxauuuuszl6, mxauwv227vh; one BYOK user): every 402 reads "requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 103510" (glm-5.3-flash), 65536 vs 937 (gemini-3.5-flash), openrouter/auto floor 131072 vs 1917-42180. The key is NOT empty - a normal reply fits - but OpenRouter reserves credit for the full max_tokens ask. Classified QUOTA_EXCEEDED (apiErrorParser.ts isAccountCreditExhaustion vetoes "can only afford" as request-level, by design) -> no credit mark -> tier stays paid -> quotaFallback retargets on HER key, never z.ai; footer says "usage limit reached, both routes". Live workaround: /settings apikey remove.
What (premises per Deck code-read on 462875b0b; verify at build): (1) find where 131072/65536 come from (model max-output default? see TASK-1189 getEffectiveMaxTokens, ModelFactory.ts:275) and cap chat max_tokens to a sane reply budget; (2) on a request-level 402 naming "can only afford N", retry once with max_tokens <= N before any model swap; (3) Lila product rule 12-05: a BYOK key that cannot pay demotes the user to FREE (z.ai eligible) - if (1)+(2) still cannot cover a minimal reply, treat as low-credit (effectiveTier has a low-credit state). Threshold for "minimal reply" is her call - bring a recommendation. Tier rules are pinned by tests (effectiveTier, quotaFallback, AuthStep, postRouteLlmAuth, promotionDemotion, hopOneFloorTarget, apiErrorParser 1156-1216): change them deliberately.
Related: TASK-1654 (402-vs-429 copy; its secondary escape (2) is this request-level 402). Source: docs/local/deck-findings-1205-pm.md section 3.
Acceptance: a BYOK key with balance for a normal reply gets one; a key that cannot cover a minimal reply demotes to free; each arm pinned by a test proven able to fail.
<!-- SECTION:DESCRIPTION:END -->
