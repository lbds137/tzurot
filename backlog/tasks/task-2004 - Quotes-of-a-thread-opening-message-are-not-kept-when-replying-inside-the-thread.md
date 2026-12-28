---
id: TASK-2004
title: >-
  Quotes of a thread opening message are not kept when replying inside the
  thread
status: To Do
assignee: []
created_date: '2026-12-28T05:06:47Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1962000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: stored quotes are scoped to the turn channel (filterChannelScopedReferences in services/ai-worker/src/services/context/referenceScopeFilter.ts, isolation rule from PR 2992). A thread made from an existing channel message has that message in the PARENT channel, so its sourceChannelId (services/bot-client/src/handlers/references/MessageFormatter.ts:124) differs from the thread id and the quote is dropped from the history row. With TASK-1975 the memory text follows the same rule, so the quote is missing there too. The character still sees it on the turn itself.

NOT verified: which message id and channel Discord reports for a reply to the starter shown inside a thread (the thread has its own system starter message), and whether forum posts are affected (their opening post should live inside the thread). Capture one real case on dev first.

What: if confirmed, keep the quote when it is the opening message of THIS thread only. Do not treat the whole parent channel as the same scope: a quote of any other parent-channel message stays out, as decided for cross-channel quotes. Both stores share channelReferenceScopeFor, so change it in one place.

Acceptance: a dev capture is recorded here; a reply to the opening message keeps its quote in the history row and in memory; a quote of another parent-channel message is still dropped; tests cover both.

Source: PR 2992 review low (c), surfaced again during TASK-1975.
<!-- SECTION:DESCRIPTION:END -->
