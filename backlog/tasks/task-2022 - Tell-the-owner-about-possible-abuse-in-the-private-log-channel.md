---
id: TASK-2022
title: Tell the owner about possible abuse in the private log channel
status: To Do
assignee: []
created_date: '2026-12-30T05:10:50Z'
updated_date: '2026-12-30T06:10:19Z'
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
Goal: Lila learns in the private log channel when one person uses the free voice engine unusually much, and decides whether to block them. The bot never blocks anyone by itself.

Queue: comes after `TASK-1824` and its release, `TASK-1847`, `TASK-1991`, and `TASK-1971`.

Scope: voice transcription only. AI replies, commands and per-server counts are OUT (free replies already have per-person and daily caps in `FreeTierRequestQuota`; own-key users pay for themselves).

Found on `develop`:
- `postOwnerChannelEmbed` (`services/bot-client/src/utils/ownerChannel.ts`) already posts to the owner's private log channel.
- `ErrorChannelReporter` shows the fail-open and one-post-per-window pattern to reuse.
- Blocked users are already stopped for both messages (`DenylistFilter`) and commands (`interactionRouter.ts:69`).

Acceptance criteria:
1. Automatic transcription: one alert when a person reaches 60 in a rolling hour. No refusal, no message to the person.
2. Installable command: KEEPS its refusal at 60 an hour, for good (this cancels the earlier "removes refusal when it ships" line). Alert when it refuses someone.
3. Which count triggers the automatic alert (per caller, or one count where the free engine is really called) is the implementer's call from the code: pick the simpler one and write the reason on the card. The command's refusal must not depend on automatic use.
4. No measuring project: one cheap read, counts only, of the highest real per-person voice count in an hour if existing records hold it; if they don't, say so on the card and go with 60.
5. The alert has the person's name and id, the server or DM, the count, and the ready block command. Never message content or transcripts. It says what it is in words, not only by colour.
6. At most one alert per person per window. Lila's own account never triggers one.
7. If counting or posting fails, transcription still works.
8. Privacy policy: check it covers this; if wording must change, Lila approves the exact text first.
9. Lila sees a picture of a sample alert before it goes live.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-30 00:23 EST (Lila ruling, AskUserQuestion in Deck session): picked `"Yes, do both (Recommended)"` — trim abuse alerts to voice messages only (automatic alerts at 60/hr without stopping) and keep the installable command's 60/hr refusal for good (alerting on refusal). This replaces the earlier card text.
<!-- SECTION:NOTES:END -->
