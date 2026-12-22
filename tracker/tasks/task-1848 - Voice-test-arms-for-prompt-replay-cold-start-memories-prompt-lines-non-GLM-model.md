---
id: TASK-1848
title: >-
  Voice test arms for prompt:replay: cold start, memories, prompt lines, non-GLM
  model
status: To Do
assignee: []
created_date: '2026-12-22T03:22:47Z'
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
