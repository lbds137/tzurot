---
id: TASK-1869
title: One path for retiring a turn across every store that holds it
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-23T06:14:51Z'
updated_date: '2026-12-23T14:11:15Z'
labels:
  - area:db
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1830000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: about 44 cards since July 2026 (Deck count, an upper figure, partly from titles) come from each delete, edit and reroll path updating the copies of a turn in its own way; examples are TASK-1859, TASK-1861, TASK-1864 and TASK-1865. A store that one path forgets keeps text the user asked to remove, or keeps wording that was replaced.

What:
1. Keep a list of every store that holds a turn or something derived from it, checked against the code, with the stated outcome for each of delete, purge, edit and reroll ("expires in N", "removed", "rewritten", "kept because").
2. Give the paths one shared way to retire a turn, by widening what exists (`forgetDeletedMessages` and `propagateDeletionToMemories` in packages/conversation-history), not by adding a parallel one.
3. A table test that fails when a store is added without a stated outcome, the same shape as the mode table of TASK-1836; use one table for both if it can serve both.

Already covered by TASK-1800 slice A (PR 3028): a reply deleted on Discord, found by the reconnect sync, retires its memories, its pending rows, the facts and the digest through `forgetDeletedMessages`.

Known gaps at filing (read in the code unless marked):
- Digests go stale on edit and reroll. `markDigestsPending` is called only from `history.ts` and `forgetDeletedMessages.ts`, and the sweep picks a finished digest only when a newer message arrives (`recentDaysDigestSelection.ts`), so the old wording stays until then.
- An edit found by the sync changes only the history row (reader report, not rechecked).
- Facts are not revisited after an edit (reader report, not rechecked).
- `llm_diagnostic_logs` (7 days) and `job_results` (delivered rows, 24 hours) are removed by age only. Undelivered `job_results` rows are not removed by that job.
- Still to read: the buffers in `MultiTagCoordinator` and `ResponseOrderingService`, kept failed BullMQ jobs, the dev copy of the owner diagnostic rows (`ownerDiagnosticLogCopy.ts`), and the memory preview filter in Redis.

Order: the store list comes before TASK-1800 slices B and C. TASK-1859 and TASK-1861 go through the shared path unless 1861 is needed sooner.

Acceptance:
- The store list is in docs/reference, with one outcome per store and per path, each citing the code.
- Delete, purge, edit and reroll call the shared path, or the list says why one does not.
- The table test goes red when a store is added with no outcome; the red run is in the PR.
<!-- SECTION:DESCRIPTION:END -->
