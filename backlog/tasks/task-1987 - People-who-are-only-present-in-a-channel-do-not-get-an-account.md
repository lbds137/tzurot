---
id: TASK-1987
title: People who are only present in a channel do not get an account
status: To Do
assignee: []
created_date: '2026-12-27T20:26:16Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1945000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: building the context for one person's reply also creates or refreshes an account row, persona and server details for everybody else in the channel window. The account-deletion confirmation says a new account appears only when the person messages the bot again, and the inactivity clock should count only a person's own use.

What: ContextAssembler (the extended-context batch) and UserService.getOrCreateUsersInBatch. Preferred: no account for people who are only in the window; show them by the name the message carries. Design together with TASK-1977, which decides what a character is told about the same people. Check first what a user would notice (names, pronouns, mentions); if something visible would break, the owner chooses.

Acceptance: a component test deletes an account, builds another person's context with that person's old messages in the window, and finds no new user, persona or server-details row, and no change to the inactivity clock of anybody who only appears there.
<!-- SECTION:DESCRIPTION:END -->
