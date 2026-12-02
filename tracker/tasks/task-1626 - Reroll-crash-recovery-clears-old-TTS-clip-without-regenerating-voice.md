---
id: TASK-1626
title: Reroll crash recovery clears old TTS clip without regenerating voice
status: Done
assignee: []
created_date: '2026-12-02T02:21:23Z'
updated_date: '2026-12-02T11:50:55Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1611000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2859 holistic release review (claude[bot]) noted the seam between #2856 (voice regen on edit/reroll) and #2857 (startup/rescan recovery in services/bot-client/src/services/character/rerollRecovery.ts). Code check: loadDiscordState sets attachmentsCleared: false, so repairDiscord -> finishEditedChunks DOES clear the stale voice attachment on a committed repair record, leaving text-only rather than stale audio, but never calls rerollVoiceRegen. What: decide whether crash-recovered committed rerolls should regenerate TTS audio (narrow: requires process death + landed commit on a voiced reply) or document text-only recovery as intentional. Acceptance: either rerollRecovery triggers voice regeneration on committed voiced repairs with a unit test, or recovery behavior is explicitly documented and closed.
<!-- SECTION:DESCRIPTION:END -->
