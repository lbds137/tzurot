---
id: TASK-1654
title: >-
  Footer blames rate limited when the real cause is an out-of-credits key -
  root-cause the 402-vs-429 mapping and sweep sibling error paths
status: To Do
assignee: []
created_date: '2026-12-04T01:19:33Z'
labels:
  - area:ai-worker
  - area:common-types
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1630000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner report 2026-12-03 (relayed via Deck): the footer sometimes says rate limited when the real cause is the user having no credits. Misleading remediation - the user waits for a limit reset that never comes instead of topping up or switching keys.
Grounding (root cause CONFIRMED by two agreeing code-read traces, 2026-12-03 - Fable's review and a session Explore trace; not yet runtime-reproduced): PRIMARY - z.ai multiplexes account arrears (business codes 1113/1309) onto HTTP 429 (services/ai-worker/src/services/zaiBusinessCodes.ts:4-10, verified at read), and parseApiError's status classification is authoritative: 429 -> RATE_LIMIT (packages/common-types/src/constants/error.ts:341) -> QUOTA_FALLBACK_REASON renders rate_limit as rate limited (discord.ts:459-460). A user whose plan/key is in arrears reads rate limited with no hint to top up; hits BYOK z.ai users too (the arrears classifier only reacts on the free-tier path, zaiBusinessCodes.ts:75). SECONDARY - three escapes into QUOTA_EXCEEDED, which ALSO renders rate limited: (1) a credits-402 whose numeric status is never extracted fails the three-conjunct CREDIT_EXHAUSTION override (apiErrorParser.ts:734-739) despite matching the credits regex; (2) request-level 402 wording (can only afford N tokens, apiErrorParser.ts:444-447) deliberately stays QUOTA_EXCEEDED; (3) unrecognized 402 wording defaults false (apiErrorParser.ts:429-432). The proactive path is safe: credit cache checked before rate-limit cache (quotaFallback.ts:278-285), rate-limit cache written only on statusCode 429 (LLMInvoker.ts:451).
Fix shape: classifyZaiBusinessError already separates account-problem from busy (zaiBusinessCodes.ts:32-34) - surface that class into the ApiErrorCategory (or map it at the reactive classify hop, quotaFallback.ts classifyQuotaFailure) so a 429 carrying an arrears code stops classifying RATE_LIMIT; close the three QUOTA_EXCEEDED escapes above; split the footer copy so usage-limit, out-of-credit, and rate-limited are distinct words - exact copy rides the Fable-approved footer design of TASK-1653; sweep sibling render/log paths (vision chain, TTS, diagnostics) per the class-sweep rule. Prior art: doc-29 (Theme: z.ai Catalog + 402 Error-Shape Verification). OWNER RULING 2026-12-03 22:18 EST (via Deck, her words: "I think that's better, so I'm in favor of it"): Fable's reason split is DECIDED - "usage limit reached" for plan/window exhaustion, "rate limited" reserved for short-term request throttles; credit/arrears copy stays "out of credit" per the accepted spec map (Fable follow-up 1 reasons). The invariant this task pins: plan-exhaustion AND arrears (1113/1309 over 429 included) never render "rate limited". Not a mockup choice.
Acceptance: an out-of-credits 402 never renders rate limited anywhere user-facing, AND a 429 carrying a z.ai arrears code (1113/1309) never renders rate limited; a plan/window-exhausted state renders "usage limit reached" (owner ruling 22:18), an arrears state renders "out of credit"; the category that reaches the footer names the actual remediation; every sibling path covered by a test proven able to fail.
<!-- SECTION:DESCRIPTION:END -->
