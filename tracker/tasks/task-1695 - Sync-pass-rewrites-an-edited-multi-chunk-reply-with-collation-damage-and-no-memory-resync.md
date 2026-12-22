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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Measured 2026-12-22 on dev (read-only, 982 character replies): this is not limited to edited replies. 881 replies equal their memory once whitespace is ignored, but only 570 equal it exactly; the other 311 differ in whitespace, the first difference mostly being a newline the memory still has and the history row lost. The empty join in collateChunksForSync explains that shape (read from the code; no single row was traced through a sync pass).

Knock-on defects to cover in the same fix, both read from the code and not run:
- rerollMemoryPlan.ts planUntriggered finds the old memory with a full-text contains plus an exact storedReply match against row.content. A synced reply that lost a newline matches nothing, so the plan is "none" and the reroll leaves the old memory in place.
- historyEditMemory.ts sameReply uses the same exact match, so another participant's memory of the same reply is skipped by Edit Response as "a different reply".

A lossless collation fixes new rows only. Rows already rewritten keep the damaged text, so both comparisons also need to ignore whitespace. TASK-1800 adds such a comparison for deletions; reuse it here.
<!-- SECTION:NOTES:END -->
