---
id: TASK-1942
title: Show one line on the first reply after a timed privacy mode ends
status: Done
assignee: []
created_date: '2026-12-24T09:25:40Z'
updated_date: '2026-12-27T19:14:17Z'
labels:
  - area:bot-client
  - size:M
  - state:dependent
dependencies: []
priority: high
ordinal: 1900000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the likeliest privacy failure is someone still typing things they think are not kept after a timed mode ran out. Owner ruling 2026-12-20: a live countdown plus one ended line on the next reply. Split out of TASK-1839 because a new footer line needs its reader in every service one release before its writer.

What: a marker mode-ended: written with the mode and kept a day past its end (needs a REDIS_KEY_PREFIXES entry and an account-erase sweep); an optional field on the routing context; the line on the next reply; an acknowledgement after delivery so a failed reply does not lose it. Never on a stranger summon, a reroll, or after a mode was turned off or replaced by hand. A session whose two switches end at different times has two ends.

Acceptance: the line shows once after a timed mode ends, with footers on or off, and never reaches the model as text.

Blocked by: the release that carries the TASK-1839 reader pattern.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3140 (8eb700ac8, 2e68a5fbc; green cloud-test tzb-mode-ended-r2-106be2090a-20261227T184307Z; claude[bot] R2 PASS). Carried lows logged in docs/local/next-pr-lows.md (R1 #2 / R2 #1 MemoryModeSessionManager.enable MULTI, R2 #2 resolveTurnMode no prod caller + all branch, R2 #3 stale wording on re-enable between arrival and delivery).
<!-- SECTION:NOTES:END -->
