---
id: TASK-1756
title: >-
  Machloket e2e: harness cannot grant a test bot its privileged intents, so the
  tier never connects
status: To Do
assignee: []
created_date: '2026-12-13T20:51:53Z'
labels:
  - area:tests
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 1720000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: doc-114 tier (TASK-1341) fails in setup against machloket-server 2192da2b0. All 5 files fail, 1 failed and 49 skipped, 121.6s. The failure is discord.js "Used disallowed intents" (gateway close 4014, observed at runtime). bot-client buildDiscordClientOptions requests the privileged intents MessageContent and GuildMembers. The server refuses IDENTIFY when the bot application lacks the flags (server Identify.ts ~186-198, gate landed 38cf3fc8a on 2026-11-03, after the 91433ff60 pin). Code-read, not probed: the test app has no flags. e2e/harness/instance.mts seeds only user flags; no application-flag seam found.

What: route to the Machloket server session. The harness needs a seam to set the test bot application privileged flags (the three self-serve bits), so the tier keeps the real bot-client options. Do not narrow the Tzurot intents to get past it: that tests an intent set production never sends.

Acceptance: pnpm test:e2e green against the pinned server commit, with buildDiscordClientOptions unchanged.
<!-- SECTION:DESCRIPTION:END -->
