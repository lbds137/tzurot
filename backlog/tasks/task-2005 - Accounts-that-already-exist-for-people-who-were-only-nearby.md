---
id: TASK-2005
title: Accounts that already exist for people who were only nearby
status: To Do
assignee: []
created_date: '2026-12-28T07:30:09Z'
updated_date: '2026-12-28T13:19:33Z'
labels:
  - area:identity
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1963000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: until PR #3157 the bot created an account, a persona and server details for people who were only in a channel, reacted, or were mentioned. New ones are no longer created. The rows made before that still exist for people who may never have used the bot.

What: a read-only count in production of accounts with no sign of own use (no messages to a character, no usage records, no characters, keys, settings or commands). Then decide what happens to them. Check first in the code whether the inactivity cleanup reaches these rows by itself now that being nearby no longer refreshes the clock, and whether last_active_at can be trusted on them: being nearby used to refresh it.

Owner question: May I run one read-only count in production of accounts that show no sign of own use?
Recommendation: yes, count first - it changes nothing, and the number decides whether a cleanup is worth building.

Acceptance: the count and its exact rule are on this card, and the owner has decided to remove the rows or leave them to the inactivity cleanup. Any deletion is a separate ask.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: owner-ruling
created: 2026-12-28T13:19:33Z

---

Owner ruling 2026-12-28: one read-only production count is approved. What happens to the rows is a separate question once the number is known.

---
<!-- COMMENTS:END -->
