---
id: TASK-2006
title: >-
  A quoted character reply shows a different time than the same reply in the
  history
status: To Do
assignee: []
created_date: '2026-12-28T07:58:30Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1964000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when a user replies to a character message, the prompt can show that message twice with two different times. The stored assistant row is stamped with the user message time plus 1 ms (services/bot-client/src/services/ConversationPersistence.ts, assistantMessageTime), so the history header shows when the user wrote. The quote shows the Discord posting time (services/bot-client/src/handlers/references/MessageFormatter.ts, message.createdAt). The gap is however long the reply took to generate, often a minute or more. When the quote is a stub that points to the full text earlier in the conversation, the time is one of the few keys the model has for finding it.

What: make both places show the same time for one message. Sketch, to check against the code first: when a reference is deduplicated against a history row, render the quote with the time of that row, so ordering by userMessageTime stays untouched. Changing the stored time is not an option without checking everything that orders by it. TASK-1614 is about the same difference between stored time and post time, in the reroll history bound; look at both together.

Acceptance: a component test with a reply generated two minutes after its trigger shows one time in the history header and in the stubbed quote. A quote with no history row keeps the Discord time.

Verified by code reading of the two lines named above. The effect on model behaviour is unproven and looks small, hence low priority.
<!-- SECTION:DESCRIPTION:END -->
