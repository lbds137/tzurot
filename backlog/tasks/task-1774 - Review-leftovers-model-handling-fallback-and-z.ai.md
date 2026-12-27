---
id: TASK-1774
title: 'Review leftovers: model handling, fallback and z.ai'
status: To Do
assignee: []
created_date: '2026-12-17T20:08:00Z'
updated_date: '2026-12-27T15:15:07Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1738000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Small leftovers from reviews of merged PRs, gathered here so they are visible. Each line was read against the code on 2026-12-17 and was still open then; the evidence is in brackets (shortened).

How to use it: a PR that touches one of these areas can take any of its lines. Tick a line when it ships (add the PR number) or when it is declined (add the reason). Check the line against the code first; a line marked "not confirmed" needs that most. The task is done when every line is ticked.

- [ ] L044.3 footer and usage: Add the footer-retention note, state the host scoping in the forwarded-strip comment, and harden addToBucket with Object.hasOwn plus a __proto__ test. [sttProvider.ts:88-92 infoUrl JSDoc has no note that URL changes must retain the old URL in BOT_FOOTER_PATTERNS.TRANSCRIPT (coupling noted only patterns-side at discord.ts:435); forwardedMessageUtils.ts:183-186 lists ...]
- [ ] L006.1 model capability checker: Fold the zero/fractional cases plus a negative into it.each([0, -1, 0.5]). [ModelCapabilityChecker.test.ts:634 (zero) and :654 (0.5) are separate `it` blocks; no negative value is tested anywhere]
- [ ] L023.1 model factory fetch wiring: Add a seam test pinning createBodyTimingFetch receives the bare (stripped) model id. [ModelFactory.ts:578 calls createBodyTimingFetch(bareModelName); ModelFactory.test.ts has no vi.mock of bodyTimingFetch and no assertion on the id passed]
- [ ] L038.1 model slot labels: Interpolate the lowercase label or reword so the slot concept appears once in BOTH_SLOT_CHAT_HINT. [services/api-gateway/src/utils/llmConfigValidation.ts:135 BOTH_SLOT_CHAT_HINT still hardcodes 'To pin this preset for chat only, retry with slot ${MODEL_SLOT_LABELS.text}.' — the 'chat' concept duplicates the ...]
- [ ] L041.2 quota fallback retarget: Use a 65536 preset in the keep tests and add Infinity/-5 rows to the clearAbsent window it.each; keep watching the resolver's 'missing or invalid' warn volume. [quotaFallback.test.ts:638/:663/:680/:721 keep tests still use a 131072 preset (= the cap, so kept vs capped is indistinguishable); llmAdvancedParams.test.ts:663 it.each([0, NaN]) lacks Infinity and -5 rows]
- [ ] L021.3 vision fallback loop: Reset attribution per attempt, pin the cache-served and BYOK arms of the served line, and consider demoting the VisionProcessor line to debug. [describeImageWithFallback.ts:556 attribution is declared once outside the tier loop with no per-attempt reset; describeImageWithFallback.test.ts:591-597 and :619-625 serve tests assert keySource 'system'/fromCache ...]
- [ ] L007.1 z.ai business codes: Add the nested error.code suppression case ({ error: { code: 1302 } } + message 1308 → 'busy'). [zaiBusinessCodes.test.ts:107-110 pins suppression only for the TOP-LEVEL `.code` (1302, 9999); no test has `{ error: { code: 1302 } }` with a message carrying 1308]
- [ ] L042.2 z.ai business codes: Add the one-line SDK comment in codesOfLink and rename the runner gate (e.g. fireZaiFreeTierReactorIfApplicable). [zaiBusinessCodes.ts codesOfLink JSDoc (:107-116) has no note that the SDK's `.code` and `.error.code` carry the same value; quotaFallbackRunner.ts:71 local is still named reactToZaiFreeTierFailure, clashing with the ...]
- [ ] L046.1 reasoning support agreement: Confirm hasReasoningSupportFallback and isReasoningModel patterns agree with checkModelReasoningSupport, or note the catalog is authoritative by design. [ModelCapabilityChecker.ts:168 supportsReasoning via hasReasoningSupportFallback(modelId); LLMInvoker.ts:305 isReasoningModel(modelName) — both live on develop; no authority note found (tzurot-b lows #2895 r5, verified 2026-12-17)]
- [ ] L047.1 affordable retry pin: Assert the retry's cacheKeyId forwarding in modelInvocation.test.ts (toHaveBeenNthCalledWith(2, expect.objectContaining({ cacheKeyId }))). [modelInvocation.test.ts:808 pins only mockMarkCreditExhausted's cacheKeyId; no assertion on invokeWithRetry's forwarded cacheKeyId (tzurot-b lows #2948 a, verified 2026-12-17)]
- [ ] L047.2 affordable retry sibling-gate comment: Say the provenance check is equivalent to LLMInvoker's `cacheKeyId !== SYSTEM_CACHE_KEY_ID` keying, not that the marking policies agree (LLMInvoker marks the system key on count-less CREDIT_EXHAUSTION; this one marks user keys on count-less QUOTA_EXCEEDED); optionally note LLMInvoker's `cacheKeyId.length > 0` precondition. [openRouterAffordableRetry.ts:116-118 comment describes the gate but not the marking-policy distinction (tzurot-b lows #2948 b, verified 2026-12-17)]
- [ ] L048.1 bodyTiming ordering: Assert the 'body received' log lands after release() in the headers-before-body test (add the not-called negative assertion before release). [bodyTimingFetch.test.ts:175-181 releases, settles, then asserts the call happened — no ordering check (tzurot-b lows #2930, read 2026-12-17)]
- [ ] L048.2 bodyTiming fixture: Add an onRelease (enqueue vs error) variant of gatedResponse() so the 'body read fails' test stops building its gated stream inline. [bodyTimingFetch.test.ts:43 gatedResponse(init) has no onRelease variant; :183-204 builds the stream inline (tzurot-b lows #2935 nit 3, read 2026-12-17)]
- [ ] L049.1 routing summary figure: Drop the "~30-entry" / "~30 entries" figures from providerRoutingSummary.ts and the ModelFactory.test.ts comment — say "the full allowlist" so the prose stops tracking the pin count. [providerRoutingSummary.ts:5 still says '~30-entry' (tzurot-b lows #2921, verified 2026-12-17); runtime file — fold into the next ai-worker modelFactory PR]
- [ ] L050.1 extraction threshold note (not confirmed): State in the extraction threshold rationale that whitespace-only deltas are excluded from progress, so a model streaming \n keepalive tokens reads as silent. [could not locate the rationale comment on develop 2026-12-17 — only jobAgeGate.ts:9 carries a 'Threshold rationale'; re-derive the file before disposing (tzurot-b lows #2934 low 5, TASK-1760 follow-up cut PR)]
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
From PR #3134 (extraction limit 180 s to 290 s), three comment and test lows:
- [ ] Comments still say 180s: FactExtractionService.ts ("a batch can run 180s"), systemModelCall.ts ("a 180s extraction batch", "run for up to 180s"), RosterBlurbGenerator.ts ("extraction’s 180s"). Name EXTRACTION_TIMEOUT_MS instead.
- [ ] FactExtractionService.test.ts: name the 300_000 bound as the built-in fetch wait for headers.
- [ ] FactExtractionService.ts: reword "Kept under the 300s fetch waits for headers".

From PR #3131 (TASK-1671, R3): (1) Follow-up: /settings apikey set transient wording for UNKNOWN/TIMEOUT (busy or unclassified 429) instead of "check your API key". (2) Drop or type local *_CLASS constants in services/ai-worker/src/services/zaiBusinessCodes.ts against ZaiBusinessClass. (3) Drop dead errorData.message read in modal.ts getErrorMessage and share 'Validation failed' fallback constant.
From PR #3133 (TASK-1539, R4): (1) Document in buildExhaustedResult (describeImageWithFallback.ts:549-556) that slow SERVER_ERROR/NETWORK chains can still get a second walk, or add a pass-1 time budget. (2) Add a seam test showing a real vision timeout arrives as ApiErrorCategory.TIMEOUT (visionFallbackChain.test.ts). (3) Point the idempotence comment in MultimodalProcessor.ts:494-497 at ZaiFreeTierAdmission.test.ts.
<!-- SECTION:NOTES:END -->
