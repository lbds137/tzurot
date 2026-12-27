---
id: TASK-1968
title: Handle an edit of a message waiting in the group hold
status: To Do
assignee: []
created_date: '2026-12-27T05:02:20Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1926000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the remainder of TASK-1925, whose delete half shipped in PR 3090. When someone edits a message during the group hold, the edit is ignored: the hold keeps input.content, and submitChatJob passes that same string on, so the prompt and the history row agree on the OLD text (code reading 2026-12-24, not reproduced at runtime). Only embeds and attachments come from the refetched message.

What: first a test that pins which text reaches the prompt and the row today. Then decide, and record why: use the new text for the prompt AND update the stored row, or keep ignoring the edit. The second is a legitimate result. Neighbour: TASK-109 adds the messageUpdate listener.

Acceptance: a test edits a message during the hold, and the prompt and the history row carry the same text; the decision is written here.
<!-- SECTION:DESCRIPTION:END -->
