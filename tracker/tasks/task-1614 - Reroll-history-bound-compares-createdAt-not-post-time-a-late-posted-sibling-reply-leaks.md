---
id: TASK-1614
title: >-
  Reroll history bound compares createdAt, not post time: a late-posted sibling
  reply leaks
status: To Do
assignee: []
created_date: '2026-11-30T07:06:00Z'
labels:
  - area:conversation-history
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1602000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: review of the TASK-1601 fix. A reroll bounds the ai-worker DB history read with createdBefore (row createdAt < bound). Assistant rows are stamped userMessageTime + 1ms (bot-client ConversationPersistence.ts:446, gateway conversationAssistantMessage.ts:119), i.e. their trigger time, not their Discord post time. So character B, pinged at T0 and posting at T2, after A's weigh-in reply at T1, has createdAt T0+1ms < T1, and a reroll of A keeps B's reply in DB history while the live fetch correctly cuts it. The triggered reroll bound (trigger.createdAt) has the same shape. Weigh-in rows are also stamped by the local clock against a Discord-clock bound.

What: bound the history read by Discord message id where the row has one (exclude rows whose first discord id is >= the bound snowflake), keeping createdAt for rows without ids.

Acceptance: a component test where a sibling reply triggered before and posted after the rerolled reply is absent from the hydrated window; the existing createdBefore tests stay green.

Same seam, second member (claude-review on #2847, finding 3): `DiscordChannelFetcher.ts` computes the live fetch's `maxAge` cutoff (`computeHistoryCutoff`) from NOW, not from the reroll bound. A bounded reroll clicked hours after the original reply gets a narrower window than the original turn had, and none at all when the gap since the bound exceeds `maxAge`. This applies to both reroll kinds. Fix shape: compute the cutoff relative to the bound when one is set. Acceptance: a test where a bounded fetch's cutoff is measured from the bound time.
<!-- SECTION:DESCRIPTION:END -->
