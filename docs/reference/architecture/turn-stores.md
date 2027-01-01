# Turn Stores

Every place that holds a conversation turn, or something made from one, and what
happens there when the turn is retired.

A turn is retired in one of five ways:

- **Delete**: the message was deleted on Discord and the sync found it gone.
- **Purge**: `/history purge` removed a channel's history.
- **Edit**: the reply was edited through the bot.
- **Discord edit**: the message was edited on Discord and the sync found new text.
- **Reroll**: the reply was replaced by a new one.

Two things are not retirement and are left out. Age-based cleanup removes old
history rows and deliberately keeps the memories made from them
(`memoryDeletionPropagation.ts`). Deleting an account has its own code path
(`AccountDeletionService.ts`).

## Outcomes

Each cell starts with one of these words:

| Word        | Meaning                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `removed`   | Taken out of use at once. A soft-deleted row is no longer read by the bot                       |
| `rewritten` | The stored text is replaced with the new text                                                   |
| `rebuilt`   | The old text is cleared at once and made again from what is left                                |
| `expires`   | Nothing acts on it; it goes by itself after the stated time                                     |
| `partial`   | Handled, except for the case the cell names                                                     |
| `gap`       | Nothing acts on it and no short time limit applies. A known defect or a choice still to be made |

`gap` and `partial` record what the code does today. They are not approval of it.

Pinned memories and facts are kept by a delete and a purge on purpose. A reroll or
an edit that would change a pinned memory is refused.

## One way to retire a memory

`packages/conversation-history/src/retireMemories.ts` removes a memory on every delete,
purge, forget and reroll path, including the memory commands and deleting a character.
Each caller runs the same two steps in a fixed order:

1. Delete the waiting `pending_memories` rows for the messages (`deletePendings`,
   `deletePendingsOfOwner`, `deletePendingsOfMessages`). A pending row left behind
   can still become a memory after its memory was removed, so it goes first.
2. Soft-delete the memory (`retireMemories`): set `visibility` to `deleted` on rows
   that are not locked.

`retireMemories` takes a `PendingsSettled` value, which only `deletePendings`,
`deletePendingsOfOwner`, `deletePendingsOfMessages` or `pendingsLeft` produce. A
caller therefore cannot skip the pending step by accident: it runs the delete, or
calls `pendingsLeft` with the reason there is nothing to delete.

The module does not filter by visibility, keep pinned groups or cascade to facts.
The first two go in the caller's `where`; the cascade runs after the caller commits.

A memory stored in several chunks is kept whole when any chunk is locked. Batch
delete, purge and forget therefore add `keepPinnedGroups(pinnedGroupsWithin(...))`
to their `where`. The batch scope is resolved in
`services/api-gateway/src/routes/user/memoryRetireScope.ts`. The pin read ignores the
timeframe, so a locked chunk outside the window still protects its siblings inside
it. Single delete writes one row and checks `isLocked` itself, so it has no group to
keep.

The ESLint rule `@tzurot/no-direct-memory-retire` reports, outside
`retireMemories.ts`, a delete on `pendingMemory` or `memory`, an update of `memory`
that sets `visibility` to anything but `normal`, and raw SQL that does either. It
sees only calls written out literally. A site with a real reason disables it and
states the reason.
The edit paths do not use the module, because an edit rewrites a memory's text
and does not remove it.

A memory is stored after its reply, so the user's message can be deleted first.
`isTurnDeleted` (`packages/conversation-history/src/deletedTurnGuard.ts`) covers
that: before a memory is stored, or a waiting one is retried, it looks up the
message's history rows. When there are rows and all are soft-deleted, the pending
row is deleted and nothing is stored.

## Postgres

Keyed by Prisma model name.

| Store                      | Holds                                            | Delete                                                                            | Purge                     | Edit                           | Discord edit                   | Reroll                                      | Code                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------- | ------------------------------ | ------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConversationHistory`      | Message text and model thinking                  | `removed` (soft; the row itself goes after 30 days)                               | `removed`                 | `rewritten`                    | `rewritten`                    | `removed` (soft; a new row takes its place) | `forgetDeletedMessages.ts`, `ConversationRetentionService.ts`, `historyEdit.ts`, `ConversationSyncService.ts`, `rerollCommit.ts`                                                                      |
| `Memory`                   | The exchange text, its summary and thinking      | `removed`                                                                         | `removed`                 | `rewritten`                    | `gap`: keeps the old text      | `removed`                                   | `retireMemories.ts`, `forgetDeletedMessages.ts`, `memoryDeletionPropagation.ts`, `purgeUntriggeredMemories.ts`, `historyEditMemory.ts`, `rerollCommit.ts`                                             |
| `PendingMemory`            | The exchange text, waiting to become a memory    | `removed`                                                                         | `removed`                 | `rewritten`                    | `gap`: keeps the old text      | `removed`                                   | `retireMemories.ts`, `forgetDeletedMessages.ts`, `memoryDeletionPropagation.ts`, `purgeUntriggeredMemories.ts`, `historyEditMemory.ts`, `rerollCommit.ts`                                             |
| `MemoryFact`               | Statements extracted from memories               | `removed` with the memory                                                         | `removed` with the memory | `gap`: keeps the old statement | `gap`: keeps the old statement | `removed` with the memory                   | `memoryDeletionPropagation.ts`, `ConversationRetentionService.ts`, `historyReroll.ts`                                                                                                                 |
| `PersonaPersonalityDigest` | A recap of recent days                           | `rebuilt`                                                                         | `rebuilt`                 | `rebuilt`                      | `rebuilt`                      | `rebuilt`                                   | `digestPending.ts`, `services/api-gateway/src/routes/user/history.ts`, `forgetDeletedMessages.ts`, `recentDaysDigestSelection.ts`, `historyEdit.ts`, `ConversationSyncService.ts`, `historyReroll.ts` |
| `JobResult`                | The reply, until it is delivered                 | `partial`: goes 24 hours after delivery, 7 days if never delivered                | `partial`: as for delete  | `partial`: as for delete       | `partial`: as for delete       | `partial`: as for delete                    | `CleanupJobResults.ts`                                                                                                                                                                                |
| `LlmDiagnosticLog`         | The full request and response, for debugging     | `expires` after 7 days                                                            | `expires` after 7 days    | `expires` after 7 days         | `expires` after 7 days         | `expires` after 7 days                      | `CleanupDiagnosticLogs.ts`                                                                                                                                                                            |
| `ExportJob`                | A copy of the user's data, made at their request | `expires` after 24 hours                                                          | `expires` after 24 hours  | `expires` after 24 hours       | `expires` after 24 hours       | `expires` after 24 hours                    | `cleanupExpiredExports.ts`                                                                                                                                                                            |
| `DiscordAssetDescription`  | A vision description of a shared sticker         | `gap`: tier-aware, keyed by the immutable sticker — nothing retires it, by design | `gap`: as for delete      | `gap`: as for delete           | `gap`: as for delete           | `gap`: as for delete                        | `AssetDescriptionStore.ts`                                                                                                                                                                            |

Purge column: a purge reaches a memory with no trigger message only if it is no
older than the oldest history row being purged. Older ones stay, and with no
history row left all of them stay. That includes the ones left by purges made
before such memories were handled (TASK-1905).

A digest shows `rebuilt` after an edit or a reroll, but the rebuild runs after the
commit, so it can be missed until a newer message arrives.

Facts stay after an edit through the bot by decision (TASK-1582). After a Discord
edit, the memory, the pending row and the facts should follow the new text; that
is not built yet (TASK-1816).

A weigh-in whose pending row existed at the purge, but whose reply is saved after
the purge, keeps the reply and loses the memory.

## Redis keys

Keyed by name in `REDIS_KEY_PREFIXES`. None of the five paths touches these.

| Store                | Holds                                                                 | Every path                                                   | Code                                              |
| -------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------- |
| `JOB_RESULT`         | A voice transcript or image description, for the job that waits on it | `expires` after 1 hour                                       | `services/ai-worker/src/services/RedisService.ts` |
| `VOICE_TRANSCRIPT`   | The transcript of a voice message                                     | `expires` after 1 hour                                       | `VoiceTranscriptCache.ts`                         |
| `VISION_CANONICAL`   | The description of an attached image                                  | `expires` after 1 hour                                       | `VisionDescriptionCache.ts`                       |
| `TTS_AUDIO`          | The spoken reply                                                      | `expires` after 30 minutes                                   | `services/ai-worker/src/services/RedisService.ts` |
| `MULTI_TAG_ENTRY`    | The user's message, while several characters reply                    | `expires` after 30 minutes, or once every reply is delivered | `MultiTagPersistence.ts`                          |
| `SINGLE_JOB_CONTEXT` | The user's message, while one character replies                       | `expires` after 40 minutes                                   | `SingleJobPersistence.ts`                         |

## Kept by hand

No list in the code covers these, so no test notices a new one. Add a row here
when you add a store of this kind.

| Store                           | Holds                                                   | Every path                                                                                                                                                                                      | Code                                                                              |
| ------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `job-results` stream            | Finished results, reply text included                   | `expires` after 24 hours (trimmed on publish and swept hourly on quiet instances; capped at ~10,000 entries); not cleared directly on account deletion, so bounded by the 24-hour age limit     | `services/ai-worker/src/services/RedisService.ts`, `cleanupRedisJobResults.ts`    |
| AI job queue                    | The request and the result of finished jobs             | `expires` after 24 hours (capped at 10 completed / 50 failed jobs on finish and swept hourly on quiet instances); not cleared directly on account deletion, so bounded by the 24-hour age limit | `services/api-gateway/src/queue.ts`, `mainWorker.ts`, `cleanupRedisJobResults.ts` |
| Reply coordinators              | Results held in memory until they can be sent           | `expires` on delivery, or at the 18-minute safety timeout                                                                                                                                       | `MultiTagCoordinator.ts`, `ResponseOrderingService.ts`                            |
| Held chatter                    | Messages held in memory while a reply is being written  | `expires` when the hold is released, by delivery or its own deadline                                                                                                                            | `CoalescingHoldRegistry.ts`                                                       |
| Development copy of diagnostics | The owner's own diagnostic rows, copied from production | `expires` after 7 days, by the development environment's own cleanup                                                                                                                            | `ownerDiagnosticLogCopy.ts`                                                       |

## How this list is held to the code

`turnStoreList.test.ts` in ai-worker compares the first two tables with the stores
that are marked as holding conversation content in `turnStoreTables.ts`. Those
tables have to name every Prisma model and every Redis prefix. A new store
therefore fails a test until someone says whether it holds content, and a store
that does fails another until it has a row here with an outcome for each path.

The test checks that the outcomes are stated and that the named files exist. It
does not check that an outcome is true. CI is what catches drift. The pre-push
hook runs no tests on a push that changes only docs, and its turbo filter selects
only the changed packages and the ones that depend on them, so a rename in another
service does not run ai-worker's list test before the push.
