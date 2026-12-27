---
id: TASK-1942
title: Show one line on the first reply after a timed privacy mode ends
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-24T09:25:40Z'
updated_date: '2026-12-27T17:29:15Z'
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
