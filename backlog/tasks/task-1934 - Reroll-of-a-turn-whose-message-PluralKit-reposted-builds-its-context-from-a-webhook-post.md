---
id: TASK-1934
title: >-
  Reroll of a turn whose message PluralKit reposted builds its context from a
  webhook post
status: To Do
assignee: []
created_date: '2026-12-24T03:57:53Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1892000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since TASK-1858 a user row that PluralKit reposted holds the copy id first, so a reroll of that turn anchors on a post written by a webhook, not by the person. The delete pass is tested for this case, but building the reroll context on such an anchor is not.

What: check rerollTurn.ts and the context building behind it with a webhook-authored trigger: whose persona, member and participant entry it uses, and which text it sends. Fix what differs from a reroll of an ordinary message.

Acceptance: a test that runs the real reroll context building on a moved row, with only Discord and the gateway faked, shows the original author and the stored text.
<!-- SECTION:DESCRIPTION:END -->
