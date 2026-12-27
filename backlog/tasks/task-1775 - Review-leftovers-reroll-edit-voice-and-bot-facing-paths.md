---
id: TASK-1775
title: 'Review leftovers: reroll, edit, voice and bot-facing paths'
status: To Do
assignee: []
created_date: '2026-12-17T20:09:00Z'
updated_date: '2026-12-27T15:15:16Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1739000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Small leftovers from reviews of merged PRs, gathered here so they are visible. Each line was read against the code on 2026-12-17 and was still open then; the evidence is in brackets (shortened).

How to use it: a PR that touches one of these areas can take any of its lines. Tick a line when it ships (add the PR number) or when it is declined (add the reason). Check the line against the code first; a line marked "not confirmed" needs that most. The task is done when every line is ticked.

- [ ] L028.1 bot-client reroll mocks (not confirmed): Re-derive the seven #2819 batch items (menu ctx type, z.infer schema, interleave case, JSDoc pins, 60s boundaries, incognito honesty, nativeEnum role) against current code before disposing. [The #2819 batch's named symbols could not be located to verify: no z.nativeEnum and no MessagePersonalityResponseSchema reference in bot-client src (renamed or fixed — cannot tell without the original review text)]
- [ ] L039.1 bot-client test mocks: Switch the mock's field check to Object.hasOwn(fields, name). [services/bot-client/src/commands/deny/detailEdit.test.ts:143 field check is still `if (!(name in fields))` — inherited keys like 'toString' would match]
- [ ] L029.2 coalescing save drain: Expand clearEntryTimers' JSDoc (cancels an in-progress drain; callers must drop or replace the entry) and clear drainCutoffResolve in the not-current early return. [coalescingHoldability.ts:443-447 clearEntryTimers JSDoc is still the one-liner 'Clear both the hold deadline timer and any active save-drain cutoff timer'; coalescingSaveDrain.ts:70-77 drain-timer callback's ...]
- [ ] L027.2 conversation sync window: Make getMessagesInTimeWindow's snowflakeSpan required (`{lower,upper}|null`) and, on the first prod row-limit line, check lead-budget rows spent take. [ConversationSyncService.ts:483 snowflakeSpan is still declared optional (`snowflakeSpan?:`); the row-limit watch target exists at :536 ('Sync window hit its row limit')]
- [ ] L033.1 gateway clients: Add a bot-client guard test that ttsRegenerate is never called through the short-timeout client, or a RouteDef doc field plumbed into the codegen docblock. [packages/clients/src/clients/transport.ts:296-299 defaults POST to GATEWAY_TIMEOUTS.WRITE; user-client.ts:1629 ttsRegenerate (a 300s+ long-poll) passes no timeoutMs; RouteDef (routes/types.ts:106+) has no doc field; ...]
- [ ] L040.1 inspect embeds: Align the summary embed's cache token lines on .toLocaleString(). [services/bot-client/src/commands/inspect/embed.ts summary view renders `**Cached Tokens:** ${llmResponse.cachedPromptTokens}...` (~:302) and `**Cache Write:** ${llmResponse.cachedWriteTokens}` (~:319) without ...]
- [ ] L030.4 reroll and edit settlement: Derive the stale-modal submit prefix from EditResponseCustomIds and re-check the other three items (409 divergence note, stale-audio window, UUID rowId schemas) against current code. [editResponse.ts:300 still hardcodes `${MODAL_PREFIX}::submit::` instead of deriving from EditResponseCustomIds (verified); the late-PATCH-409 reconciliation, stale-audio window guard, and rowId z.string().uuid() ...]
- [ ] L031.2 reroll and edit settlement: Make filterValidDiscordIds take readonly and drop the caller copies, and drop the redundant negative call assertion. [packages/common-types/src/constants/discord.ts:304 filterValidDiscordIds still takes `ids: string[]` (non-readonly, callers copy at rerollTurn.ts:68); MessageContextBuilder.test.ts:1192-1195 ...]
- [ ] L032.5 reroll and edit settlement: Restore the settlement-member JSDoc, gate the dropped-record log on dropRecord being defined, comment the holder race, add the rejection-fallback test, and assert success status/JSON directly in the fallback-revive tests. [rerollSettle.ts:294-304 settlement interfaces have no member JSDoc; rerollAbort.ts:93-96 fires onRefused (the 'Reroll dropped a record' logger, rerollSettle.ts:157-160) even when dropRecord is undefined; ...]
- [ ] L045.2 visibility cache invalidation: Add the defense-in-depth comment beside tryInvalidateCache and type the mock with Pick<...> before the widening cast. [visibility.ts:72-83 calls tryInvalidateCache with invalidateAll() and no comment explaining defense-in-depth vs the per-id notify; visibility.test.ts:176-184 createMockCacheInvalidationService casts `as unknown as ...]
- [ ] L034.7 voice regenerate: Sweep the seven voice-regen lows: header parity, import path, stale comments, check order, log fields, and the schema strictness. [gatewayServiceCalls.ts:630 `String(user.bot)` (client sends boolean String(isBot)); :384 comment still says 'STT_GATEWAY (240s)' while timing.ts:64 is 540_000; audioProviderKeys.ts:20 imports ...]
- [ ] L037.1 voice resolution routes: Tighten the bypass test to the exact zero placeholder and add expect(mockFetchAllTzurotVoices).not.toHaveBeenCalled(). [services/api-gateway/src/routes/user/voice-resolution.test.ts:365 bypass test still asserts `voices: expect.any(Object)`; no mockFetchAllTzurotVoices not-called assertion inside that test (:330-366)]
- [ ] #3084 denylist cache load: Log the number of entries and pages in handleGetDenylistCache; the removed 10,000 cap warning was the only report of the list size. [review of PR 3084, 2026-12-24]
- [ ] #3121 single-job recovery discard (1): Decide/note whether non-expired `source message unavailable` / `personality inaccessible` discards should stay silent rather than posting "timed out" (job may still be running or message deleted on purpose). [review of PR 3121, 2026-12-27]
- [ ] #3121 single-job recovery discard (2): Decide whether sentinel-personality webhook identity for inaccessible personality is acceptable or should use plain bot `channel.send`. [review of PR 3121, 2026-12-27]
- [ ] #3121 single-job recovery discard (3): Cap non-expired discard notices too, or add a comment noting `MAX_EXPIRED_DISCARD_NOTICES` intentionally covers only expired entries. [review of PR 3121, 2026-12-27]
- [ ] #3121 single-job recovery discard (4): Comment or reorder `drainOrphanHandlers` relative to `responseOrderingService.shutdown()` in `services/bot-client/src/index.ts`, and add a shutdown-order test. [review of PR 3121, 2026-12-27]
- [ ] #3121 single-job recovery discard (5): Document in `OrphanedJobNotifier.isAnswered` that an `isResultInFlight` early return relies on in-flight delivery or stream re-claim to release the slot. [review of PR 3121, 2026-12-27]
- [ ] #3121 single-job recovery discard (6): Note that the 2h TTL turns a failed `SingleJobPersistence.delete` into a visible false timeout notice on restart (already commented, untested). [review of PR 3121, 2026-12-27]
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
From PR #3130 (TASK-1591, R2): (1) Make hop-cap path in rerollJobResult.ts a true fail-safe ("unknown" -> keep all) or reword docstring/comment/test/Residue from "fails safe" to "best effort". (2) Update readSuccessorCandidates docstring (also runs under lock; omitted attemptId keeps all). (3) Note cost of unindexed job_results JSON-path scans inside abort tx (or track expression index). (4) Note narrow concurrent descendant-row race in Residue. (5) Add unit call-order case for in-tx re-read (historyReroll.test.ts) and simplify hop-cap chain test (rerollJobResult.test.ts).
From PR #3132 (TASK-1659, R2): (1) Reword "fails open on DB error" test/catch comment in transcribe.ts/transcribe.test.ts (or pin fallback to lower tiers). (2) Note user-tier DB error is now cached for TTL by shared resolver. (3) Note unrelated invalid user-default field now drops footerStyle via full-object ConfigOverridesSchema validation. (4) Consider snowflake-shaped check on channelId (packages/common-types/src/schemas/api/transcribe.ts) instead of z.string().min(1). (5) Release notes: admin-default and channel footerStyle now apply to standalone STT including system callers (previously always compact).
<!-- SECTION:NOTES:END -->
