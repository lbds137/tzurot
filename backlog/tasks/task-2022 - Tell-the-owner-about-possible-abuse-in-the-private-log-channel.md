---
id: TASK-2022
title: Tell the owner about possible abuse in the private log channel
status: To Do
assignee: []
created_date: '2026-12-30T05:10:50Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1980000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Goal: when one person's (or one server's) use is far above normal, post one alert to the owner's private log channel. The bot never blocks or slows anyone by itself; the owner decides whether to block the user.

Queue: comes after `TASK-1824` and its release, `TASK-1847`, `TASK-1991`, and `TASK-1971`.

Found on `develop`:
- `postOwnerChannelEmbed` (`services/bot-client/src/utils/ownerChannel.ts`) already posts to the owner's private log channel.
- `ErrorChannelReporter` shows the fail-open and one-post-per-window pattern to reuse.
- `recordCommandEvent` already records commands per user.
- Blocked users are already stopped for both messages (`DenylistFilter`) and commands (`interactionRouter.ts:69`).

Acceptance criteria:
1. Signals: voice transcriptions (automatic and the installable command), AI replies, and commands, counted per person over a rolling hour, and per server for the first two.
2. Thresholds: for voice transcriptions, the flag line is **60 per person per rolling hour**, automatic and installable command counted together (decided). Still measure first from existing records (counts only, no content) for AI replies, commands, and per-server lines, set thresholds well above normal, and record the numbers on this card.
3. The alert includes the person's name and id, the server, what was counted, the count beside the usual level, and the ready block command to copy. Never message content or transcripts.
4. At most one alert per person per signal per window, with a follow-up only if it keeps growing a lot. The owner's own account never triggers an alert.
5. Fail-open: if counting or posting fails, the message or command still works.
6. Privacy policy: "Usage records" already names preventing infrastructure abuse. Check whether counting voice transcriptions and showing them to the owner is covered; if wording must change, the owner approves the exact text first.
7. Accessibility: the alert states what it is in words, not only by embed colour.
8. The owner sees a sample alert picture before it goes live.
9. When the alert ships, the installable command stops refusing at 60 and only flags, so voice has one number and it is a flag, not a limit. Remove the refusal, its message, and its tests in the same PR.
<!-- SECTION:DESCRIPTION:END -->
