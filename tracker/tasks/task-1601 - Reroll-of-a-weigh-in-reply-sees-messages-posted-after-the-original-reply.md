---
id: TASK-1601
title: Reroll of a weigh-in reply sees messages posted after the original reply
status: In Progress
assignee:
  - Tzurot
created_date: '2026-11-28T23:22:00Z'
updated_date: '2026-11-30T06:04:00Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1591000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila prod smoke 11-28 (beta.253). Rerolling Emily's weigh-in from 11-27 20:15 produced a reply to a YouTube link Lila posted 11-28 14:20, 18h later. A reroll must regenerate the turn as of the original reply time. The smoked reply was a Chime In (handleChimeIn in characterTurn.ts runs the weigh-in path), so every chime-in reroll hits this, not an edge case.

Root cause (code-read, consistent with the prod log: Reroll job submitted triggered=false, request c4c9063e): the weigh-in branch of services/bot-client/src/services/character/rerollTurn.ts anchors on createSyntheticWeighInAnchor (characterTurn.ts:152, now-time), and MessageContextBuilder.ts:202 drops the before bound for weigh-in mode, so the live Discord fetch returns the latest channel messages; excludeDiscordMessageIds only removes the old reply itself. context.reroll.historyBefore is set only for the triggered branch (rerollTurn.ts:187), so ai-worker channelHistoryHydration.ts:88 hydrates DB history unbounded too. The triggered branch is bounded on both seams (before: anchor id, historyBefore: trigger.createdAt).

What: for a weigh-in reroll, bound both seams at the old reply: the live fetch before discordMessageIds[0], and historyBefore at the reply time (snowflake of discordMessageIds[0] or a preflight field from the gateway).

Acceptance: a seam test where a message posted after the old weigh-in reply is absent from both the Discord-fetched and the DB-hydrated context of the reroll; the triggered path unchanged. Add to beta.254 with TASK-1585/1596.
<!-- SECTION:DESCRIPTION:END -->
