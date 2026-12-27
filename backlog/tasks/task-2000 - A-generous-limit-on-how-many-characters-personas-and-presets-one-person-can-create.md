---
id: TASK-2000
title: 'A generous limit on how many characters, personas and presets one person can create'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1958000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: no create route counts what a person already has. Owner decision 2026-12-27, "Yes, a generous one": numbers well above normal use, shown to the owner before release; the bot owner is exempt, and nobody loses anything they already have.

What: a count check in the create handlers for characters, personas (both create sites), text presets and voice presets, with a clear message. Voice presets were not part of the question the owner answered: name them as new when showing the numbers. The numbers come from the highest count per kind in production, a read that needs the owner's yes first.

Acceptance: the owner has seen the four numbers; tests at the limit, one below, for the bot owner, and for somebody already above it (keeps everything, cannot add).
<!-- SECTION:DESCRIPTION:END -->
