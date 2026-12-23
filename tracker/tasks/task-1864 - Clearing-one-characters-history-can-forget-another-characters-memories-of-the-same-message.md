---
id: TASK-1864
title: >-
  Clearing one characters history can forget another characters memories of the
  same message
status: Done
assignee: []
created_date: '2026-12-22T18:30:42Z'
updated_date: '2026-12-23T02:47:56Z'
labels:
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1825000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: propagateDeletionToMemories (packages/conversation-history/src/memoryDeletionPropagation.ts:49) selects memories by Discord message id only. One message can address several characters, so a history purge for one character also marks the other characters' memories of that message deleted, and the facts drawn from them. Read from code, not observed live. deletePendingMemoriesForMessages in the same file already takes a scope.

What: give propagateDeletionToMemories the same optional scope (personalityId, optional personaId) and pass it from ConversationRetentionService.clearHistory; the locked-memory count uses the same scope. Being fixed on the TASK-1800 slice A branch.

Acceptance: a component test purges one character and the other character's memory of the same message stays; red without the scope.
<!-- SECTION:DESCRIPTION:END -->
