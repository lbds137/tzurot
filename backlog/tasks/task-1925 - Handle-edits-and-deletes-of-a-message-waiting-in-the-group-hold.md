---
id: TASK-1925
title: Handle edits and deletes of a message waiting in the group hold
status: To Do
assignee: []
created_date: '2026-12-24T01:31:28Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1884000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a held message is saved to history when the hold starts, and the release reads the live Discord message. If the person edits it during the hold, the reply may answer the new text while history keeps the old one; a delete is not noticed. The mismatch is inferred from the code and was not reproduced.

What: first show it with a test through CoalescingHoldRegistry and the release path (which text reaches the prompt in each branch is not established). Then, on release, check the message again: if it is gone, drop it; if it changed, update the stored row so reply and history agree. Neighbour: TASK-109 adds the messageUpdate listener.

Acceptance:
- A test edits a message during the hold; the prompt and the history row carry the same text.
- A test deletes a message during the hold; it is not answered.
<!-- SECTION:DESCRIPTION:END -->
