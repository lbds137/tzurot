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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Grounding corrections (2027-01-01): the card's two cites drifted. `buildSingleRebuiltTurn` lives in the CLI/DB bridge script (scripts/rebuildPromptSample.ts:271), not the engine file named here — the actual budget site is the engine's `computeHistoryBudget` (promptRebuild.ts:207-253), reached through `rebuildTurnPrompt`; the script inherits the fix. `DEV_SYNC_EXCLUSIONS` does not exist anywhere in the repo; the disclosure lives in the computeHistoryBudget docstring instead.

Landed shape (PR branch fix/prompt-rebuild-window-clamp): `clampContextWindow(configured, getZaiCodingPlanContextLength(personality.model))` — production's exact clamp for every z.ai-catalog model (both resolver paths end at the pure catalog helper); the OpenRouter-cache arm is NOT mirrored (live Redis read, values drift → nondeterministic rebuilds) and is disclosed in the docstring, with `historyBudgetTokens` as the caller's lever. Three tests pin: the clamp mirror (glm-5 at 400k configured == 200k), the unclamped unknown-model boundary, and the override precedence.
<!-- SECTION:NOTES:END -->
