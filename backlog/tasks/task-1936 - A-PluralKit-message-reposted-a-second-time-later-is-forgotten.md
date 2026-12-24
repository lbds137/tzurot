---
id: TASK-1936
title: A PluralKit message reposted a second time later is forgotten
status: To Do
assignee: []
created_date: '2026-12-24T03:58:49Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1894000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PluralKit can repost a message again (pk;reproxy, or a member change), which deletes the first copy and posts a second. TASK-1858 looks for a copy only within PROXY_REPOST.REPOST_WINDOW_MS (10 s) after the newest id the row holds, so a second repost after that window reads as a deletion and the message and its memory are forgotten.

What: first check on a real message what the PluralKit lookup answers for the second copy (which original it names). Then decide whether a vanished copy may be followed to a later one; this stays within the owner ruling of 2026-12-23 only if a webhook post appeared and a stored message vanished.

Acceptance: the measured answer is recorded here, and a component test covers a second repost outside the window with the chosen outcome.
<!-- SECTION:DESCRIPTION:END -->
