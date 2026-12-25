---
id: TASK-1952
title: 'PR 3090 round-2 review lows: held-survivor follow-ups'
status: To Do
assignee: []
created_date: '2026-12-25T05:39:46Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1910000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Five lows from the round-2 PASS review (2026-12-25, merged as PR 3090). 1: the 60s grace window means deleted survivors younger than that still answer - record the limit, and the Round-1 F1 note saying stays held should say submitted; consider waiting or re-checking up to the grace limit. 2: the stale-cycle guard drops a live survivor and its skipped contexts with no counts-only warn (CoalescingHoldRegistry onAlive path). 3: handoffReleasedSurvivor lives in heldMessageCheck.ts but is fan-out code - move it to a module whose name fits (coalescingSurvivorHandoff.ts, or beside coalescingSaveDrain.ts). 4: the clearEpoch check in isReleasedSurvivorCycleCurrent is redundant with the cycleId check - the docstring should say belt-and-braces. 5: the latency docstring covers only the 10008 path - non-10008 fetch failures pay the REST client retry and timeout before failing open; mention it or wrap the fetch in a short timeout.
<!-- SECTION:DESCRIPTION:END -->
