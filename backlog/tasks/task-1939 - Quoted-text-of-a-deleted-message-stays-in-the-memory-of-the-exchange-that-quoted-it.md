---
id: TASK-1939
title: >-
  Quoted text of a deleted message stays in the memory of the exchange that
  quoted it
status: To Do
assignee: []
created_date: '2026-12-24T06:36:35Z'
labels:
  - area:ai-worker
  - size:M
  - state:owner
dependencies: []
priority: medium
ordinal: 1897000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when a user replies to a message, its text is added to the memory of that exchange as "[Referenced content: ...]" (buildContentForEmbedding in services/ai-worker/src/services/MemoryPersistenceService.ts). When the quoted message is later deleted on Discord, the memory of the exchange it belonged to is forgotten, but the memory of the exchange that quoted it keeps the text. From reading the code; not reproduced. TASK-1930 covers the copies in conversation history only.

What: when a deletion is noticed, find memories whose text holds the quote and act as decided below. The memory row does not record which message was quoted, so the ids would have to be stored first.

Acceptance:
- A component test quotes a stored message, stores the memory, deletes the source, and the memory no longer holds the quoted text.
- The rest of that memory is kept.

Owner question: when someone deletes a message on Discord, should the bot also cut its text out of other memories that quoted it?
Recommendation: yes, cut only the quoted part and keep the rest of the memory - deleting a message reads as wanting its words gone, and the person who quoted it did nothing to lose their own memory.
<!-- SECTION:DESCRIPTION:END -->
