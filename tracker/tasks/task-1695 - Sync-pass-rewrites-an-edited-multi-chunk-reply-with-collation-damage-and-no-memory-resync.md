---
id: TASK-1695
title: >-
  Sync pass rewrites an edited multi-chunk reply with collation damage and no
  memory resync
status: To Do
assignee: []
created_date: '2026-12-06T15:17:39Z'
labels:
  - area:conversation-history
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1668000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: collateChunksForSync joins chunks with an empty string (packages/common-types/src/services/conversationSyncDiff.ts:65, checked at 0e75f7655) while splitMessage trims chunks and collapses blank-line runs, so a multi-chunk reply (Edit Response allows 4000 chars) can collate to text that differs from the stored row; contentsDiffer is exact, and updateMessageContent then overwrites the row (ConversationSyncService.ts:161-162, 333-343) without touching memory. Also: buildEditedChunks uses the default decorateForcedSplits=true (bot-client utils/editResponse/chunkPlan.ts:25) although the option doc says to disable it for user text, and stripBotFooters is not end-anchored, so a mid-text footer lookalike is stripped on the sync read. Partly affects any multi-chunk reply; Edit Response widens it. Code-read only (TASK-1604 Edit Response retro).
What: a real-chain test feeding buildEditedChunks output through collateChunksForSync and contentsDiffer; fix the collation or the split so a round trip is lossless.
Acceptance: that test passes with no diff for a >2000-char edit with paragraph breaks at chunk edges.
<!-- SECTION:DESCRIPTION:END -->
