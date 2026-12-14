---
id: TASK-1759
title: >-
  Machloket e2e: DM MESSAGE_CREATE lacks channel_type, so discord.js drops DMs
  on uncached channels
status: To Do
assignee: []
created_date: '2026-12-14T03:47:18Z'
labels:
  - area:testing
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 1724000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Machloket MESSAGE_CREATE for a DM carries guild_id null but no channel_type key (raw frame captured by the slice-3 e2e collector; grep of mk-e2e-server src for channel_type hits only command/select code). discord.js 14.28.1 builds a DM channel for an uncached channel only from channel_type (MessageCreate.js handle passes type only when channel_type is in data; Action.getChannel adds recipients only for type DM; Channels.createChannel then returns undefined), so the message is dropped even with Partials.Channel. Code-read, not runtime-confirmed beyond the dropped event. Real Discord sending channel_type is inferred, unprobed.

What: the Machloket server adds channel_type to MESSAGE_CREATE (at least for DMs). Delivery routed to the Machloket Server session via the Deck handoff. Then flip the e2e tripwires in tests/e2e/machloket/messages.e2e.test.ts (post-reconnect cold DM and first DM from a never-seen person) from pinned-drop to delivered.

Acceptance: with a Machloket build that sends channel_type, a first DM from a never-seen person reaches bot-client MessageCreate in the e2e tier, and the tripwires are flipped.
<!-- SECTION:DESCRIPTION:END -->
