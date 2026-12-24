---
id: TASK-1835
title: >-
  Resolve the turn mode once on arrival, carry it in the job, and store it on
  both rows
status: Done
assignee: []
created_date: '2026-12-21T23:21:12Z'
updated_date: '2026-12-24T02:33:19Z'
labels:
  - area:ai-worker
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1797000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a turn should have one mode, fixed when its message arrives, that every later step reads from the job.

What: resolve the mode in the gateway user-context call every turn already makes; declare turnMode on the job, request and response schemas and carry it in the job; write it on the user row and the assistant row while still writing the two older marks; the worker stops reading the mode store; a store error fails the turn with the standard retry notice before any model call; reroll and edit use the stricter of the stored and current mode; a reply answering several people takes the strictest mode among them.

Acceptance: mode-contract table in the PR; the field survives each schema hop (sentinel tests); real-chain test per turn kind; no mode-store read left in ai-worker. Depends on TASK-1834; ships one release after it. Carry PR 2985 round 2 low (c).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Found while grounding TASK-1834 (read on develop at 03437cd53):

- Three paths write only the old marks and must also write `turnMode`: `RETROACTIVE_INCOGNITO_PATCH` in `messageMetadataMerge.ts`, `markTriggerUserRowsIncognito` via `incognitoMetadata` in `conversationAssistantMessage.ts`, and `committedRowMetadata` in `rerollAttempt.ts`, whose `...kept` spread retains the old row value. Until then the shared reader takes the stricter of both marks.
- The routing-context endpoint has no Redis dependency today (`packages/identity/src/RoutingContextResolver.ts`), and slash turns call it twice, so the mode must be read once and carried.
- Modes of skipped authors are read after the model call (`skippedDeferredMemories.ts`); they need the same move to arrival.
- From the PR 3010 review: a reroll carries only the incognito mark and its kind (`rerollAttempt.ts`, `historyReroll.ts`), so a stored `usesPast: false` is lost across a reroll. Carry the whole resolved mode.
- From the PR 3015 review: a turn that ends in an error or timeout notice reaches the save step with a synthetic result that has no metadata (`buildSyntheticErrorResult`, `synthesizeFailureResult`, read by `incognitoFields` in `SlotDeliveryService.saveTurn`). The notice row is then saved with no mark, and `markTriggersIfIncognito` in `conversationAssistantMessage.ts` leaves the triggering user row unmarked too. Take the mode from the job, not from the result, on every error path (failure listener, orphan sweep, multi-character timeout), with a test per path.

- Carried from TASK-1840: `LEAVES_TRACE_WHERE` (`packages/common-types/src/services/storedTurnModeSql.ts`) is spread into a where clause and takes the caller's `OR`/`AND` keys. Make it nestable before giving it a second caller.

Split into three PRs. A: the mode is resolved on arrival and carried in the job (branch feat/carry-turn-mode). B: the mode is written on the user, assistant, error and partial rows and on the old-mark-only paths above, a reroll or edit uses the stricter of stored and current, a reply answering several people uses the strictest. C, one release later: the worker stops reading the mode store. B also takes PR 2985 round 2 low (c) and PR 3018 round 1 low (a). Its dependency TASK-1834 is merged.

A merged 2026-12-23 (PR 3035). From its review, for B: `resolveTurnMode` always returns `knowsYou: true`, so set it from the summon anonymity BEFORE any row stores the mode; and `/routing-context` reads the mode a second time when the caller already has one, so a Redis failure there can fail a turn whose mode is known (skip the read, or accept it in the mode contract). Also correct the comment above the assistant-row persist in `MessageHandler.ts`: long-term memory is gated on resolved anonymity and the turn mode, not on isWeighIn.

B is split again: B1 carries the mode on the bot-side job contexts and writes it on user, assistant, error and partial rows; B2 takes the old-mark patch paths, the reroll stricter-of, the strictest mode for a reply to several people, and the nestable `LEAVES_TRACE_WHERE`.

B1 merged 2026-12-23 (PR 3038). B2 is split again: B2a is the reroll, the edit and patch pins and `LEAVES_TRACE_WHERE`; B2b is the strictest mode for a reply to several people. Left for later slices:

- An anonymous summon still sends the gateway's mode, `knowsYou: true`, as `context.turnMode` in the job. It has no effect today because the worker's summon branch returns before it reads the mode. Send all off for it before the worker takes the mode from the job alone (B2b, at the latest C).
- Before the old marks (`incognito`, `incognitoKind`) are retired, the two retroactive patches `markHistoryWindowIncognito` and `markTriggerUserRowsIncognito` must write `turnMode`; today they write only the marks.

B2a merged 2026-12-23 (PR 3040), with a test that the worker honours a reroll's `usesPast`. A reroll whose job carries no mode can still use the past: accepted, and stated in the PR.

B2b is next, in a simpler shape than first planned: the bot takes the strictest value of each setting when it submits the job, and the gateway leaves alone a user row whose own stored mode leaves a trace. No new wire field.

B2b merged 2026-12-23 (PR 3042): a reply to several people runs under the strictest value of each setting, an unknown mode counts as no past and no trace, each user row keeps its own mode, and an anonymous summon sends all off in its job. Slice B is complete. Only slice C is left (the worker stops reading the mode store); it lands after release 3.1.0. PR 3042 review lows for it are in the carried-lows file.

C merged 2026-12-23 (PR 3068): the worker takes the mode from the job and no longer reads the mode store; a job without a mode uses no past and leaves no trace. All three slices are done. PR 3068 review lows are in the carried-lows file. Still true for whoever retires the old marks (incognito, incognitoKind): the two retroactive patches markHistoryWindowIncognito and markTriggerUserRowsIncognito must write turnMode first.
<!-- SECTION:NOTES:END -->
