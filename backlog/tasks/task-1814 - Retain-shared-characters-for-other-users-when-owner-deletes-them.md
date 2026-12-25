---
id: TASK-1814
title: Retain shared characters for other users when owner deletes them
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-20T18:29:05Z'
updated_date: '2026-12-25T11:57:51Z'
labels:
  - area:api-gateway
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1777000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Deleting a character currently cascades through every user's history, memories, and facts on one click. Owner ruling (2026-12-20, matching TASK-322): keep characters other people have used.

What: when other users have data with a character, remove the owner's access and delete only the owner's own data (history, memories, pending memories, facts, digests, settings, aliases) while keeping the character and other users' data; characters with no other users delete as today. The same rule applies to whole-account deletion.

Acceptance: gateway and bot-client implementation with tests for shared (kept, closed to new people) and unused (deleted) characters, on both the single delete and whole-account deletion; privacy policy wording approved before merge.

Owner ruling (2026-12-21): a kept public character closes to new people. People who already have data with it carry on as before; nobody new can find it or start using it. The holding account owns it, so only the bot owner can edit it or fully delete it. This needs a stored closed mark and one access rule in the character loader (`PersonalityLoader.buildAccessFilter`).

<!-- SECTION:DESCRIPTION:END -->
