---
id: TASK-1848
title: >-
  Voice test arms for prompt:replay: cold start, memories, prompt lines, non-GLM
  model
status: To Do
assignee: []
created_date: '2026-12-22T03:22:47Z'
updated_date: '2026-12-23T10:49:06Z'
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
<!-- SECTION:NOTES:END -->
