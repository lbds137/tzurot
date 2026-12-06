---
id: TASK-1680
title: >-
  openrouter/free resolves a null context window, so guest turns on the floor
  keep 0 of 20 memories
status: To Do
assignee: []
created_date: '2026-12-06T09:50:00Z'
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
<!-- SECTION:DESCRIPTION:END -->
