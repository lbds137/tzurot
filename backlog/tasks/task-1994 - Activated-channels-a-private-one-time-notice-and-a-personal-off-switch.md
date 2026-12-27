---
id: TASK-1994
title: 'Activated channels: a private one-time notice and a personal off switch'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1952000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: in a channel with an activated character, every member's message gets a reply, on that member's own key or free allowance. Nobody is told, and there is no personal setting to stop it. Owner decision 2026-12-27, "Notice and off switch".

What: people with their own key get one private notice the first time this happens; everybody gets a personal setting to stop being answered in such channels. Mentioning a character still works with the setting off. PersonalityTriggerProcessor is where the activated character is chosen. The setting needs a home in the user settings and probably a migration. Notice and setting texts follow the terminology of the existing settings.

Acceptance: tests for the first reply with a key (notice once, private), a second reply (no notice), a guest (no notice), and the setting off (no reply to an ordinary message, a reply to a mention).
<!-- SECTION:DESCRIPTION:END -->
