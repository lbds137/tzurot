---
id: TASK-1939
title: >-
  Quoted text of a deleted message stays in the memory of the exchange that
  quoted it
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-24T06:36:35Z'
updated_date: '2026-12-25T06:44:04Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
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

Ruling (Lila, 2026-12-24): yes, cut only the quoted text out of other memories; the rest of each memory stays.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Design settled 2026-12-25 (grounding on develop incl. PR 3070's rework; dispatched to agy gemini):
- Rides the delete pass, not a new pipeline: the cut joins forgetDeletedMessages as a post-commit follow-up (propagateDeletionToFacts pattern), driven by the same quotingIds removeStoredQuotes already computes. Hooks come through ConversationSyncEditHooks (already the gateway→sync injection interface): writeMemoryContent (the single allowlisted content writer — embedding + summary reset stay atomic), retireFactsOfMemories + the re-extraction enqueuer reused from memoryEditPropagation.
- Candidate shape mirrors the user-edit path exactly: visibility normal, type memory, isSummarized false, skip locked (pinned) with a log, skip chunked with a warn — the same limitation the edit path documents. memories.messageIds hold Discord ids, so candidates = memories where messageIds hasSome the QUOTING rows' discordMessageId values (not the deleted source's).
- Text surgery keyed by the deleted row's content as a substring of the quote segment; segments joined '\n\n' inside one '[Referenced content: …]' block (ReferencedMessageFormatter searchText join); REFERENCED_BLOCK_RE (memoryContentSplit) parses the block but anchors at string end, and stored content carries an assistant half after the block, so the parser is pinned to the stored shape, verified before building.
- No schema change: the card's count precondition is resolved by design, not measurement — the cut is additive cleanup whose misses degrade to today's behavior, so the linked-ids chain needs no new column. Dev has no organic rows to count (deployment skill: dev proves nothing about data shape); the count was deciding a column, and the column is no longer wanted.
- Facts derived from cut memories: retired + re-extracted via the existing cascade (locked/corrected retained). No new fact machinery.

Grounding 2026-12-24 (code reading on develop, not reproduced):
- Build after PR 3070 merges: the cut belongs beside forgetDeletedMessages.ts, which that PR changes. TASK-1930 waits for the same reason and covers the copy on the history row; do them together or one after the other.
- The source ids may not need a new column. A memory's message_ids lead to the user row in conversation_history, and its messageMetadata.referencedMessages entries carry discordMessageId (StoredReferencedMessage in common-types message.ts). Limits: this works only while that row is kept; triggerReferenceWriter.ts can write to the most recent row instead of the trigger; a weigh-in memory has empty message_ids. Count how many memories holding "[Referenced content:" can be linked this way before choosing.
- All quotes of a turn are joined into one block (searchText in ReferencedMessageFormatter.ts), so with several quotes only the deleted one's text may go.
- An edit of the text must also cover: the embedding, the stored summary and its hash (made from the old text), facts extracted from the memory, oversized memories split into chunks, and waiting pending_memories rows. Pinned memories are kept by every delete path today; whether the cut applies to them is not covered by the ruling.
<!-- SECTION:NOTES:END -->
