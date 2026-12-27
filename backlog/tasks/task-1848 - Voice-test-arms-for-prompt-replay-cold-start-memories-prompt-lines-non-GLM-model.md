---
id: TASK-1848
title: >-
  Voice test arms for prompt:replay: cold start, memories, prompt lines, non-GLM
  model
status: Done
assignee: []
created_date: '2026-12-22T03:22:47Z'
updated_date: '2026-12-27T05:02:58Z'
labels:
  - area:tooling
  - size:M
  - state:dependent
dependencies: []
priority: high
ordinal: 1810000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: characters share one legal and bookkeeping vocabulary. Nobody has separated whether the model starts it cold, or history and memories feed it.

What: arms over the same characters and the same invented openings, several replies each. A = card plus current Default prompt, with NO same-channel history, cross-channel history, recent-days digest or memories. B = A plus memories. C and D = A plus one candidate prompt line each (text stays out of tracked files; test use only). E = A on a non-GLM model. F = A plus cross-channel history as configured.

Exists already: prompt:replay run (variants with append-system, repeats, interleave) and score (word patterns plus a blind judge). Missing: samples built from invented openings instead of logged turns, and a client for a non-GLM model (packages/tooling/src/prompt/prompt-replay/client.ts is z.ai only). B and F run only if they go through the bot pipeline itself; the replay client does not, so they are skipped until a dev-bot route exists.

Blocked by: the z.ai week is at its stop until 2026-12-24 11:46.

Acceptance: outputs for A, C, D and E in reports/prompt-replay/, scored by word pattern and blind read; no live setting or system_prompts row touched.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Key comparison, added 2026-12-21: arm A (no history, no memories) against a normal-context arm. If A shows the habit at the usual rate, context is not the driver and summaries will not fix it. Prior evidence: TASK-1346 v3 found no gain from removing tic sentences from context on glm-5.4 (1.38 vs 1.22 per 100 sentences). TASK-1852 waits on this result. Untested idea proposed by the Characters session, not approved by the owner: rewrite only the offending sentences of a new reply before sending; trial offline on past replies first.

Before switching the recap on for everyone (PR 3041 review, 2026-12-23): run pnpm ops digest:candidates --env prod with the switch counted as on, and EXPLAIN the candidate query on prod. The sweep makes at most 10 recaps per run, one run every 10 minutes, so past about 120 active user-and-character pairs each recap refreshes more slowly than the 2 h design; decide then whether to raise the interval or the cap.

2026-12-24: arms A, C and D are running on glm-5.4 as prompt:replay runs t1848-cold (6 characters, 8 invented openings, no history, memories, facts or digest) and t1848-normal (24 rebuilt turns with full context, for the key comparison). The rules were fixed before the first call. The characters are the same in all arms; the samples are built by a local script from rebuilt turns, so no new code was needed. Still open: arm E needs a client for a non-GLM model and a price, then a yes from Lila. B and F stay skipped.

2026-12-24, normal arm finished: 16 of 45 base replies (36%) used a listed word, 2.7 per 1,000 words. Neither prompt line showed an effect (line 1: 8 of 23 replies, p = 0.62; line 2: 8 of 20, p = 1.0). With 24 turns, only a large effect could have shown. The cold arm runs until the evening; the key comparison waits for it.

2026-12-24, cold arm finished (384 of 384 calls usable). Cold base: 22 of 192 replies (11.5%) used a listed word, 0.94 per 1,000 words, against 35.6% and 2.71 with full context. The ratio is 0.35, which the rule fixed beforehand calls "context feeds it". The size is loose (95% interval about 0.12 to 0.95, computed afterwards), and the cold openings are also lighter topics than the real turns. The habit is not zero cold: two of six characters never showed it, one still did in 28% of replies. Prompt line 1: no shown effect (p = 0.87). Prompt line 2: hits fell from 11.5% to 5.2% (exact p = 0.047) with no effect in the normal arm, so it needs the blind voice read before anyone recommends it. Open: that read, and arm E.

Closed 2026-12-27 as split: arms A, C and D and the key comparison are done (context feeds the habit). The blind read of line 2, arm E and the recap pre-switch checks moved to TASK-1967.
<!-- SECTION:NOTES:END -->
