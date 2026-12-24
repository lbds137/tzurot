---
id: TASK-1923
title: Character import asks before it overwrites a character
status: To Do
assignee: []
created_date: '2026-12-24T01:30:35Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1882000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: importing a file for a character you already own replaces the current card at once, so hand edits made since are lost without a warning.

What: when the import finds an existing character the caller may edit, show a confirmation that names it, then save. The save is in services/bot-client/src/commands/character/import.ts; buildDeleteConfirmation and buildConfirmAction in utils/confirmation/confirmAction.ts are the parts to reuse. Neighbour in the same file: TASK-1873.

Acceptance:
- Importing over an existing character shows a confirmation with its name; cancel changes nothing.
- Importing a new character asks nothing.
- Tests cover confirm, cancel and the new-character path.
<!-- SECTION:DESCRIPTION:END -->
