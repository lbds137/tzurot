---
id: TASK-1830
title: Denylist stored-history filter skips bot-guild BLOCK on the bot-owner path
status: To Do
assignee: []
created_date: '2026-12-21T10:56:55Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1793000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the bot-guild BLOCK gate (DenylistFilter, interactionDenylistGate) returns early for the bot owner, so the owner can trigger a turn in a bot-guild-BLOCKed guild. There isBlocked(anyone, guildId) is true for everyone, so the live fetch filters every author, but getBlockedUserIds deliberately skips bot-guild entries, so the ai-worker stored-history filter gets no denied ids and drops nothing.
What: decide the fix shape (an all-authors-denied flag on the envelope scope, or have getBlockedUserIds enumerate the guild) and pin it in the DenylistCache parity table.
Acceptance: with a bot-guild BLOCK and the owner as trigger, no other user stored row or quote reaches the prompt; the parity test seeds a bot-guild BLOCK.
Owner-only path, so low exposure.
<!-- SECTION:DESCRIPTION:END -->
