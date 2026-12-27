---
id: TASK-1681
title: >-
  /inspect divides by contextWindowSize || 1, rendering percentages like System
  641000%
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-06T09:50:37Z'
updated_date: '2026-12-27T01:53:30Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1654000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila /inspect screenshot 2026-12-05 (request 0a0985ab) showed "System 641000%". buildDiagnosticEmbed (bot-client inspect/embed.ts, per Deck code-read) divides by contextWindowSize || 1. TASK-1680 (openrouter/free null window) removes the trigger, but the guard is wrong either way.
What: when the window is unknown, render the absolute token counts and say "window unknown" instead of a percentage.
Source: docs/local/deck-free-tier-findings-1205.md item 2.
Acceptance: a null/zero window renders no percentage; pinned by a test.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Runner unit tzurot-1681-inspect-window FAILED criteria b and c (12-09, per Deck): the red row for the inspect-embed test was missing. Fix the brief (require that test to go red before the fix) and requeue when the wind-down lifts.
<!-- SECTION:NOTES:END -->
