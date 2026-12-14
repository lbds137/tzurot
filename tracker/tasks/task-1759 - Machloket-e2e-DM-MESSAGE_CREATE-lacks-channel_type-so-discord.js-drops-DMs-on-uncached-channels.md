---
id: TASK-1759
title: >-
  Machloket e2e: DM MESSAGE_CREATE lacks channel_type, so discord.js drops DMs
  on uncached channels
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-14T03:47:18Z'
updated_date: '2026-12-14T20:09:08Z'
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
Why: Machloket MESSAGE_CREATE for a DM carries guild_id null but no channel_type key (raw frame captured by the slice-3 e2e collector; grep of mk-e2e-server src for channel_type hits only command/select code). discord.js 14.28.1 builds a DM channel for an uncached channel only from channel_type (MessageCreate.js handle passes type only when channel_type is in data; Action.getChannel adds recipients only for type DM; Channels.createChannel then returns undefined), so the message is dropped even with Partials.Channel WHEN THE CLIENT HAS NO CACHED COPY of the DM channel. Runtime evidence: after a reconnect, a fresh client gets the raw MESSAGE_CREATE but emits no MessageCreate (slice-3 post-reconnect test). Discord documents channel_type as an optional MESSAGE_CREATE field (gateway-events docs, Message Create extra fields).

Second divergence (runtime-observed, slice-3 diagnostic): when a never-seen person sends a first DM, Machloket sends the bot a CHANNEL_CREATE (type 1, with recipients) before the MESSAGE_CREATE, so the channel is cached and the message IS delivered. Discord's change log (API v8, 2020-07-28) says bots no longer receive Channel Create for DMs; read from a fetched summary, not verbatim. So against Machloket the first-DM path never exercises Partials.Channel, and the partials canary (doc-114) cannot bite.

What: Machloket Server (its TASK-427, routed via Deck) adds channel_type to MESSAGE_CREATE, and stops sending CHANNEL_CREATE for DMs to bots (confirm the Discord change-log line verbatim first). Then flip the e2e tests in tests/e2e/machloket/messages.e2e.test.ts: the post-reconnect drop pin becomes delivered, and the it.todo partials canary becomes a real test.

Acceptance: with a Machloket build that does both, a first DM from a never-seen person reaches bot-client MessageCreate with no CHANNEL_CREATE pre-announce, a bare client without Partials.Channel does not, and the post-reconnect DM is delivered.
<!-- SECTION:DESCRIPTION:END -->
