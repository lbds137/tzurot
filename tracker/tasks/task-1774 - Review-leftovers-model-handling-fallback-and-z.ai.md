---
id: TASK-1774
title: 'Review leftovers: model handling, fallback and z.ai'
status: To Do
assignee: []
created_date: '2026-12-17T20:08:00Z'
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
<!-- SECTION:DESCRIPTION:END -->
