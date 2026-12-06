---
id: TASK-1680
title: >-
  openrouter/free resolves a null context window, so guest turns on the floor
  keep 0 of 20 memories
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T09:50:00Z'
updated_date: '2026-12-06T14:15:14Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1653000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: prod 2026-12-05 06:26Z (/inspect request 0a0985ab + ai-worker logs): the guest ladder fell from google/gemma-4-31b-it:free (429 x3, shared upstream pool) to openrouter/free; its context window resolved to null ("Token allocation" log: contextWindowTokens=null); memory budget kept 114 of 7679 tokens, so 0 of 20 memories were included. Real quality loss on every floor-served guest turn.
What: give router ids (openrouter/free, openrouter/auto) a context window - the catalog has none for a router; pick a conservative known floor (the smallest window the router may serve) and use it when the catalog returns null. Also decide what a null window should do in general (never budget memories to ~0). Related: TASK-569 (model vs :free context-length conflation in the same lookup).
Source: docs/local/deck-free-tier-findings-1205.md item 1.
Acceptance: a floor-served turn budgets memories from a non-null window; null-window fallback pinned by a test proven able to fail.
ROOT CAUSE 2026-12-06 (code-reading, not runtime-confirmed; corrects the "What" above - the catalog is not the culprit): the retarget path (quotaFallbackRunner.ts:600 and :259, AuthStep.ts:305) calls applyConfigToPersonality (quotaFallback.ts:534) with the synthesized floor config from selectFloorTarget / resolveGuestSafeFreeDefault ({model, provider} only). applyConfigToPersonality uses applyLlmOverrideParams clearAbsent mode, and contextWindowTokens is in LLM_CONFIG_OVERRIDE_KEYS (packages/common-types/src/schemas/llmAdvancedParams.ts:436), so the retargeted personality carries contextWindowTokens=undefined. resolveEffectiveContextWindow -> clampContextWindow(undefined, catalogLength) = Math.min(undefined, cap) = NaN; pino logs NaN as null. NaN then propagates: MemoryBudgetManager budget NaN, every "tokensUsed + t <= NaN" is false, selectMemoriesWithinBudget returns wrapper overhead only (the 114). History budget is NaN too (untraced). No guard catches non-finite values anywhere.
Fix shape: (1) the retarget keeps the personality's contextWindowTokens when the target config does not set one (then the clamp caps it to the new model's limit); (2) defense in depth - resolveEffectiveContextWindow falls back to the AI_DEFAULTS window with a warn when configured is not a finite positive number. Tests: applyConfigToPersonality(p with 131072, bare floor config) keeps a finite window; resolveEffectiveContextWindow({contextWindowTokens: undefined}) with a mocked 200000 catalog length returns a finite number - both red today.
<!-- SECTION:DESCRIPTION:END -->
