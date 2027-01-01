---
id: TASK-2035
title: promptRebuild history budget skips the model context-window clamp
status: In Progress
assignee:
  - Tzurot
created_date: '2027-01-01T05:18:47Z'
updated_date: '2027-01-01T10:21:04Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1992000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried review low from PR #2973 round 2 (picked up by the prompt-replay thinking-capture PR's Residue section). The rebuild sampler computes a fixed history budget while production clamps the budget to the model context length via `resolveEffectiveContextWindow(personality)`, so rebuilt samples can diverge from production prompt shape on long histories.

What: call `resolveEffectiveContextWindow(personality)` in `buildSingleRebuiltTurn` (services/ai-worker/src/services/eval/promptRebuild.ts) so the budget mirrors production, or disclose the missing clamp in `DEV_SYNC_EXCLUSIONS` plus the mode contract.

Acceptance: a rebuilt turn with an oversized history uses the clamped budget (test pins the number), or the exclusion is documented where the mode contract lives.
<!-- SECTION:DESCRIPTION:END -->
