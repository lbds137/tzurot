---
id: TASK-1832
title: >-
  Research: upstream-slop reduction for character replies (per-turn dice, seed
  banks, heard-speech roll)
status: To Do
assignee: []
created_date: '2026-12-21T15:06:35Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1794000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila flagged a r/SillyTavernAI post (12-21, "Even fewer tokens, even less determinism", a 10.6k-token system prompt tested on one card) that attacks the same narrative beat recurring on every regeneration, instead of banning phrases. Per turn the model lists the obvious continuations to avoid, writes 5 first-person thoughts seeded from human-behaviour banks plus one offscreen-life seed, turns each into a candidate action, weights them, and an external RNG picks one; quiet speech gets a heard-roll (e.g. 70/20/10).
What: a measured evaluation of whether the transferable parts help Tzurot: (a) pick the candidate or roll the dice in code, not in the model; (b) per-turn seed banks injected by the pipeline; (c) keep deliberation out of stored history; (d) the misheard-speech roll. Weigh output tokens and latency per Discord reply, and whether the OpenRouter models in use can follow a multi-thought protocol.
Evidence caveat: 5 regenerations of one card, self-scored; the author says they cannot tell improvement from luck. Treat as a hypothesis. Measure the repeat-beat rate on real Tzurot regenerations first, before any build.
Acceptance: a written finding with the measured baseline repeat rate and a go/no-go per idea (a-d), recorded on this task. Not a build task.
Source: reddit.com/r/SillyTavernAI/s/BarKDrSpQ6 (read via deck-agent-chrome, windowed).
<!-- SECTION:DESCRIPTION:END -->
