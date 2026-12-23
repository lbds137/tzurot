---
id: TASK-1619
title: 'Reroll: regenerate TTS audio for the rerolled text'
status: To Do
assignee: []
created_date: '2026-11-30T18:20:00Z'
labels:
  - area:bot-client
  - state:owner
dependencies: []
priority: medium
ordinal: 1606000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the 11-27 ruling scoped voice regeneration to Edit Response (TASK-1585). Reroll of a voiced reply today clears the audio and never regenerates (TTSStep excludes rerolls at TTSStep.ts:300-305; rerollResultHandler clears attachments on commit), so a reroll silently drops voice from a voiced reply.
What: after a reroll of a reply that had voice, reuse the TASK-1585 tts-regenerate mechanism and reattach to the final last chunk. Same gates: had voice, voice still on, BYOK pays, failure keeps the reroll and says so.
Promote when: Lila rules on the owner question below. If yes: sequence after the reroll stabilization batch (TASK-1589..1593) to avoid widening an area already under review.
Owner question: should Reroll regenerate voice audio the way Edit Response now does?
Recommendation: yes — same mechanism as TASK-1585 at the cost of one TTS call per reroll, but land it after the stabilization batch, not inside TASK-1585.
<!-- SECTION:DESCRIPTION:END -->
