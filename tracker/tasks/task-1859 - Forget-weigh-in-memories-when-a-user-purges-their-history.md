---
id: TASK-1859
title: Forget weigh-in memories when a user purges their history
status: To Do
assignee: []
created_date: '2026-12-22T13:48:51Z'
labels:
  - area:api-gateway
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 1820000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a history purge (clearHistory in ConversationRetentionService) finds memories through the Discord ids in their messageIds. A memory of an untriggered turn (weigh-in, chime-in) is stored with no messageIds, so a purge leaves it live and the character can still recall the purged exchange. Found by reading the code while planning TASK-1800; not observed live.

What: when a purge deletes an assistant row that has no trigger, also forget its unpinned memory and the facts learned from it. Reuse the planner TASK-1800 slice A adds (planDeletedReplyMemories in packages/conversation-history), within the batch bounds the purge already has. Pinned memories stay. An ambiguous match is kept and counted.

Acceptance: a PGLite test purges a channel holding a weigh-in reply and its memory, and shows the memory forgotten, a pinned one kept and an unrelated one kept. Do this after TASK-1800 slice A is merged.
<!-- SECTION:DESCRIPTION:END -->
