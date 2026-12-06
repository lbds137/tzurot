---
id: TASK-1698
title: >-
  Reroll anchors max-age and context-epoch cutoffs to now, not to the original
  reply
status: To Do
assignee: []
created_date: '2026-12-06T15:19:04Z'
labels:
  - area:conversation-history
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1671000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: packages/common-types/src/services/historyCutoff.ts:36-38 computes Date.now() - maxAge and applies the current epoch; it feeds the live fetch (DiscordChannelFetcher.ts:242) and the DB window (ConversationHistoryService.ts:684 via channelHistoryHydration.ts:81) with no reroll adjustment. A reroll of a reply older than maxAge, or after /conversation reset, gets truncated or empty history the original never saw. Related, same as-of class: LTM retrieval has no upper time bound for a reroll (MemoryRetriever.ts:161-227), so the memory of the old reply can feed its regeneration when no history shipped; cross-channel history takes no createdBefore (ContextAssembler.ts:382-389). Code-read only (TASK-1604 Reroll retro; TASK-1601 fixed the createdBefore bound only).
What: anchor time-relative cutoffs, LTM retrieval and cross-channel history to the reroll as-of time.
Acceptance: a real-chain reroll test of a reply older than maxAge keeps its original history.
<!-- SECTION:DESCRIPTION:END -->
