---
id: TASK-440
title: >-
  Live dedup subtraction trusts pre-truncation history - reconcile with the
  shipped chat_log set
status: Deferred
assignee: []
created_date: '2026-08-05T16:52:00Z'
updated_date: '2026-12-28T12:46:04Z'
labels:
  - area:ai-worker
  - size:M
dependencies: []
priority: medium
ordinal: 440000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: #1978 (TASK-387) derives carriedByChatLog from context.rawConversationHistory at Step 1, but <chat_log> is finalized by budget selection at Step 2.5/4, which drops OLDEST entries when over budget. If the quoted entry (carrying imageDescriptions) is truncation-dropped AFTER the stub subtracted against it, the paid description reaches NEITHER the stub NOR the chat log - silent content loss, worse than the double-render #1978 fixed. Raised by the #1978 review (Medium); accept-and-track was the review-offered disposition because the in-PR fix is structurally blocked: the rendered reference block feeds budgetOptionsBase (ConversationalRAGService ~:396), so selection depends on reference size and a post-selection re-render reopens the budget - the exact circular shape the replay path avoids by building its index from selectedEntries.

Trigger conditions (all required): reply-to-message dedup + enriched description + the quoted entry old enough to be budget-dropped (long history x tight context window). The TEXT side of this family (stub pointing at a truncated-out entry) is PRE-existing and older than #1978; media newly joined it.

Fix shapes: (a) render full refs for budget estimation, project deduped stubs AFTER preselectHistory with the carried set reconciled against the shipped ids / oldestSelectedTs (conservative: estimation with full-size refs slightly under-allocates history); (b) fold into the doc-8 family fix (budget-adjacent code trusting PRE-truncation state for POST-truncation-dependent decisions - same class as the #1645 STM/LTM hole).

Acceptance: a deduped reference whose history entry is dropped by budget selection renders its description in the stub (subtraction cancelled); a sequencing/budget test pins it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Deferred trigger: after:2027-03-15 - review date; the event line (historyMessagesDropped above zero in prod, the TASK-447 watch) rides alongside. Checked 2026-12-28: still true, ConversationInputProcessor.ts builds carriedByChatLog from the history before trimming and nothing reconciles it with what shipped. It needs a trimmed entry to lose anything; trimming was last measured 2026-08-06 (0 of 89 requests). If the watch fires, this one goes first, because it loses content.

Checked 2027-01-01 (W53 drain, post-3.8.0): premise intact — the only PreselectedHistory reconcile consumer is filterShippedMemories (ContentBudgetManager.ts:232-278, the STM/LTM memory dedup), which never touches carriedByChatLog; no reference-stub reconcile exists. New grounding: oldestSelectedTs + shippedMessageIds are now computed and returned from preselectHistory (ContentBudgetManager.ts:166-186, built for that memory filter), so fix shape (a)'s ingredients are already plumbed and the reconcile is smaller than when filed.
<!-- SECTION:NOTES:END -->
