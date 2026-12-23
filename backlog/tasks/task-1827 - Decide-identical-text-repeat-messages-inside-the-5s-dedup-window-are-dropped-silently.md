---
id: TASK-1827
title: >-
  Decide: identical-text repeat messages inside the 5s dedup window are dropped
  silently
status: To Do
assignee: []
created_date: '2026-12-21T05:34:24Z'
labels:
  - area:api-gateway
  - size:S
  - state:owner
dependencies: []
priority: medium
ordinal: 1790000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: after #2994 the dedup hash omits context.triggerMessageId, so two distinct Discord messages with identical text and no attachments from one user to one character inside the window collapse to one job; msg2 saves its user row then gets no reply and no notice (RedisDeduplicationCache.hashRequest, PersonalityChatManager submitChatJob). User-visible.
What: owner call - either add triggerMessageId to the hash payload (gateway retries and redelivered events still dedupe; deliberate repeats stay apart; recommended) or document the collapse as intended.
Acceptance: chosen behavior pinned by a RedisDeduplicationCache test.
Owner question: should a deliberate repeat of identical text within the dedup window get its own reply, or be absorbed as a double-send?
Recommendation: key on triggerMessageId - a repeat then gets its own reply, while gateway retries and redelivered Discord events still dedupe because they carry the same trigger id.
Source: claude-review round 2 on PR 2994.
<!-- SECTION:DESCRIPTION:END -->
