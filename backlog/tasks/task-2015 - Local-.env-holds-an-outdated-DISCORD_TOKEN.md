---
id: TASK-2015
title: Local .env holds an outdated DISCORD_TOKEN
status: To Do
assignee: []
created_date: '2026-12-28T14:46:54Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1973000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the DISCORD_TOKEN in the local .env of the Deck checkout gets a 401 from Discord (GET /users/@me, tried by the Machloket Server session on 2026-12-28; not repeated here), so a local bot start would fail to log in. pnpm ops run --with DISCORD_TOKEN cannot supply the current one: the variable is not in the shared tier of the dev environment.

What: put the current dev bot token in .env (a command the owner runs, the value never printed), or drop the line if nobody starts the bot locally. Do not reset the token: the deployed dev bot uses it.

Acceptance: GET /users/@me with the .env token answers 200 as the dev bot, or .env and .env.example no longer carry the key and the env-example guard passes.
<!-- SECTION:DESCRIPTION:END -->
