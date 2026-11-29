---
id: TASK-1603
title: >-
  Reroll of a triggered reply soft-deletes the trigger and reply rows via the
  conversation sync
status: Done
assignee: []
created_date: '2026-11-28T23:30:00Z'
updated_date: '2026-11-29T16:49:00Z'
labels:
  - area:conversation-history
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1593000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PROD, beta.253. Lila 11-28 23:28Z rerolled a COLD reply in #tzurot: gateway logged Soft deleted messages not found in Discord deletedCount=2 (channel 1373639377682563122) 5s after the reroll job (rowId 2770e54b, triggered=true, request 5e00030b), then Reroll aborted oldRowLive=false; the retry answered not one of your character replies. Every triggered reroll fails and deletes two history rows.

Cause (code + log): a triggered reroll fetches Discord with before: trigger id (MessageContextBuilder.ts:202), then syncWithDatabase (MessageContextBuilder.ts:258) runs ConversationSyncService.applyDeletes, whose window is createdAt >= oldest observed with NO upper bound (getMessagesInTimeWindow). The trigger row and the reply row sit after the fetch window, are absent from the snapshot, and are soft-deleted. Hypothesis, unverified: a normal turn hits the same seam for any row persisted after the fetched batch.

What: bound applyDeletes at the newest observed timestamp (createdAt <= newest) so rows outside the observed span are never judged; seam test with a row newer than the snapshot. Then restore the two soft-deleted rows (prod write, Lila present) or accept the loss.

Acceptance: component test where a DB row newer than every observed message survives sync; a triggered reroll in dev keeps its trigger and old row until commit. Testing gap to close in the same PR: the reroll tests mocked the Discord fetch and the sync separately, so no test ever fed a before-bounded snapshot into applyDeletes; add a wiring test that passes the reroll's real fetch window to the sync with only Discord and Prisma faked.
<!-- SECTION:DESCRIPTION:END -->

## Notes

- 2026-11-29 01:2x EST (Lila present, her yes via AUQ): restored the two prod rows. 2ace7438 (user trigger, created_at 23:27:37.281 = its snowflake time) and 2770e54b (assistant reply, created_at 23:27:37.389 while its Discord message 1576379110064787498 is 23:27:47.547). Count-guarded transaction, deleted_at cleared on both, verified by a follow-up SELECT. Evidence for the fix: assistant rows are stamped before their own Discord post, so a createdAt upper bound is inexact for them; a snowflake bound is exact.
- 2026-11-29: SHIPPED in beta.254 (fix #2837, release PR 2838; prod deploy success 16:48Z). Deviations recorded at ship: the normal-turn exposure (coalesced survivor, persist-trigger race, slash-turn echo) is code-read only, never runtime-confirmed; rows whose ids are not parseable snowflakes are never judged; during a mixed-version deploy, an old gateway ignores the anchor for one turn; a multi-chunk reply straddling the anchor is still exposed (TASK-1606 item 1). Owner smoke for the reroll is pending in CURRENT.md § beta.254 smoke. The weigh-in anchor is TASK-1605.
