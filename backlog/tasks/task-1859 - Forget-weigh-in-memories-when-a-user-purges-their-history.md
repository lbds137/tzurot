---
id: TASK-1859
title: Forget weigh-in memories when a user purges their history
status: In Progress
assignee:
  - '@tzurot-b'
created_date: '2026-12-22T13:48:51Z'
updated_date: '2026-12-23T16:16:59Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1820000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a history purge (clearHistory in ConversationRetentionService) finds memories through the Discord ids in their messageIds. A memory of an untriggered turn (weigh-in, chime-in) is stored with no messageIds, so a purge leaves it live and the character can still recall the purged exchange. Found by reading the code while planning TASK-1800; not observed live.

What: when a purge deletes an assistant row that has no trigger, also forget its unpinned memory and the facts learned from it. Reuse the planner TASK-1800 slice A adds (planDeletedReplyMemories in packages/conversation-history), within the batch bounds the purge already has. Pinned memories stay. An ambiguous match is kept and counted.

Acceptance: a PGLite test purges a channel holding a weigh-in reply and its memory, and shows the memory forgotten, a pinned one kept and an unrelated one kept. Do this after TASK-1800 slice A is merged.

Design (12-23, replaces the planner wording above): TASK-1800 slice A is merged, so this is ready after TASK-1861, which edits the same rules. The planner does not fit a purge: it reads neighbouring rows the purge has already hard-deleted, treats replies in later batches as live, and costs several queries per reply with 1000 replies per batch. A purge removes every row in its scope, so the fix forgets by scope instead: unpinned, non-imported memories with no message ids, in the purged channel, character and persona, stored since the oldest purged row. Pending rows go first. Nothing is matched by text, so there is no ambiguous case to count.
<!-- SECTION:DESCRIPTION:END -->
