---
id: TASK-1754
title: 'no-raw-content-literals: bot-client copy outside commands/ escapes the ratchet'
status: To Do
assignee: []
created_date: '2026-12-13T21:17:00Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1720000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: no-raw-content-literals scopes to services/bot-client/src/commands/ only (commandsRelativePath, packages/tooling/src/eslint/no-raw-content-literals.ts:51-55). Commit 0e21f53e7 moved the character-turn engine to services/bot-client/src/services/character/ (characterTurn.ts, randomPick.ts, slashChatGates.ts); its raw Discord copy (budgets 2/1/1 when probed under a commands path) has been outside the rule since, and its allowlist entries were inert (removed in TASK-1744).

What: decide the rule scope: widen to all of services/bot-client/src/ (measure the new-violation count first) or to an explicit list of user-facing dirs; re-seed budgets for newly covered files.

Acceptance: user-facing raw copy anywhere in bot-client src is either catalog-rendered or budgeted; the scope is stated in the rule header.
<!-- SECTION:DESCRIPTION:END -->
