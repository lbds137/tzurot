---
id: TASK-1869
title: One path for retiring a turn across every store that holds it
status: Done
assignee: []
created_date: '2026-12-23T06:14:51Z'
updated_date: '2026-12-23T23:46:01Z'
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

Gaps found while fixing TASK-1861 (read in the code, none reproduced):
- `personality/delete.ts` counts pending memories, then deletes them only when that count was above zero, so one created in between keeps its text after the character is gone. Drop the condition.
- `memorySingle.ts` soft-deletes one memory and never looks at pending rows. Examined 2026-12-23 (code reading): no pending delete is needed. A pending row can outlive its stored memory, but the retry inserts under the same id with `ON CONFLICT (id) DO NOTHING` (`PgvectorMemoryAdapter.ts`), so a deleted memory stays deleted. A chunk that was never stored can still appear later; it was not part of what the user deleted.
- A reroll abort with no usable job result deletes pending rows only for the row's own persona, but updates memories for all of the owner's personas. A pending row under another persona survives and can be stored later.
- An edited reply rewrites a pending row's text in place. The retry then writes a memory id that differs from the one an earlier plan or job result named.
- Memory and pending ids are hashes of the exchange text. When two exchanges, or two reroll attempts, have identical text, removing one removes the memory of the other. Reporting the existing pending id on a unique violation was considered and rejected: an abort would then delete a pending row owned by a different live exchange. The fix is an owner check, not a wider id list.
- Forgetting a recent time window (`executeForgetWindow` in `memoryIncognito.ts`) updates memories first and history rows second. A reroll commit or abort locks the history row first and memories second. Run together on the same rows they can deadlock; Postgres then rolls one of them back with an error. Read in the code, not reproduced, and older than the TASK-1861 fix. The shared path should fix one lock order.

Slices of the shared path (2026-12-23):
- A: `retireMemories.ts` in packages/conversation-history (pending rows first, then memories), used by the package's own delete and purge, and a lint rule that makes any other site give a written reason.
- B: reroll commit, abort and sweep move onto it.
- C: the memory routes and `personality/delete.ts` move onto it. In the same slice, apply the TASK-1865 rule there: `memoryBatch.ts`, `memoryBatchHelpers.ts` and `memoryIncognito.ts` check the pin per row (read in the code, not reproduced), so a long memory with one pinned chunk loses its other chunks. A pin on any chunk keeps the whole memory.

Order: the store list comes before TASK-1800 slices B and C. TASK-1859 and TASK-1861 go through the shared path unless 1861 is needed sooner.

Acceptance:
- The store list is in docs/reference, with one outcome per store and per path, each citing the code.
- Delete, purge, edit and reroll call the shared path, or the list says why one does not.
- The table test goes red when a store is added with no outcome; the red run is in the PR.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped: store list and table test, with its red runs (PR 3047), shared module and lint rule (PR 3061), reroll (PR 3062), memory commands and character deletion (PR 3063), review follow-ups (PR 3066). Edits do not use the module because they rewrite a memory and do not remove it; turn-stores.md says so.

What became of each gap (2026-12-23):
- Digests stale after an edit or a reroll: shipped (PR 3056).
- An edit found by the sync changes only the history row: TASK-1816.
- Facts after an edit: they stay after Edit Response by owner ruling (TASK-1582, ruling 4). After a Discord edit: TASK-1816.
- Diagnostic logs and `job_results` go by age only: stated in turn-stores.md as they are (7 days; 24 hours after delivery, 7 days if never delivered).
- Buffers, kept BullMQ jobs, dev copy of diagnostics: read and listed in turn-stores.md. The `job-results` stream and the kept jobs have no time limit: TASK-1919.
- `personality/delete.ts` conditional delete: shipped, it no longer depends on a count.
- `memorySingle.ts` and pending rows: ruled out, no delete is needed (reason above).
- Reroll abort leaving another persona's pending row: shipped (`deletePendingsOfOwner`).
- An edited pending row gets another memory id, and exchanges with identical text share one: TASK-1920.
- Lock order when forgetting a time window: shipped, history rows are locked first. A test pins the order; two sessions at once were not tested.
- A repost moves the pending row and its memory to the copy, and the memory stays; a true deletion clears the waiting row: shipped (PR 3070, TASK-1858).
<!-- SECTION:NOTES:END -->
