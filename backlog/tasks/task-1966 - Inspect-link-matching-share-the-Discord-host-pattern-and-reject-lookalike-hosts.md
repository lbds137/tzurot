---
id: TASK-1966
title: >-
  Inspect link matching: share the Discord host pattern and reject lookalike
  hosts
status: To Do
assignee: []
created_date: '2026-12-27T02:40:21Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1924000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the PR 3122 review left two lows. MESSAGE_LINK_REGEX in services/bot-client/src/commands/inspect/lookup.ts writes its own discord(?:app)?.com host, so a host added to DISCORD_HOST_PATTERN (packages/common-types/src/utils/discordInstanceOrigin.ts) would not reach /inspect. The regex is also unanchored, so notdiscordapp.com/channels/1/2/3 parses as a message link. The only effect is a lookup of an id the user typed.

What: export a host fragment without the scheme from discordInstanceOrigin.ts, build DISCORD_HOST_PATTERN and the lookup regex from it, and require a boundary before the host.

Acceptance: one shared host fragment, a test that a lookalike host is not parsed, and the existing lookup tests pass unchanged.
<!-- SECTION:DESCRIPTION:END -->
