---
id: TASK-1867
title: Edit and reroll miss a held message when another reply landed in between
status: To Do
assignee: []
created_date: '2026-12-22T23:45:15Z'
labels:
  - area:api-gateway
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 1828000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Edit Response and reroll look for the other messages a shared reply answered only back to the character's previous reply (`findSiblingCandidates`, called at services/api-gateway/src/routes/user/historyEditMemory.ts:154). Mentions and attachments are never held, so one of them can be answered between a held message and the reply that later answers it. The held person's memory then keeps the old text after an edit, or survives a reroll.

What: use the whole hold window, as the deleted-reply planner will once PR 3028 merges with its second review round (planned as `findHeldMessageCandidates` in packages/conversation-history). Do NOT widen the window without the same check for another live reply with the same text: the reroll commit deletes sibling memories with no persona filter, so widening alone would delete the wrong person's memory.

Acceptance:
- A component test: a held message, an interleaved mention reply, then the shared reply. Edit updates and reroll replaces the held person's memory.
- A component test: another live reply with the same text in the window. Its memory is untouched by edit and by reroll.
- The edit and deleted-reply planners share one candidate function; the old bound is gone.
<!-- SECTION:DESCRIPTION:END -->
