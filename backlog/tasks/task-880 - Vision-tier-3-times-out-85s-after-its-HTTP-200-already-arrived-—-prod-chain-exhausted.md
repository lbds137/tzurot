---
id: TASK-880
title: >-
  Vision tier 3 times out 85s after its HTTP 200 already arrived — prod, chain
  exhausted
status: Deferred
assignee: []
created_date: '2026-09-03T21:41:00Z'
updated_date: '2026-12-22T19:56:54Z'
labels:
  - area:ai-worker
  - size:M
dependencies: []
priority: medium
ordinal: 30
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: runtime-observed in prod 2026-09-03, requestId 18030278-987f-4b88-8023-42c022238f3b, job image-18030278-987f-4b88-8023-42c022238f3b-image. An owner image went undescribed because the vision fallback chain exhausted. Two of the three tiers are explained (content refusals, below); the THIRD is not, and it is the reason this is filed high.

The anomaly, from the pino time= fields rather than the log-line timestamps: the qwen/qwen3.5-397b-a17b tier was intercepted at time=1788471076411, the custom fetch logged Custom fetch received response status=200 ok=true contentType=application/json at time=1788471081128 (4717 ms later, a healthy response), and the invocation then failed with AbortError category=timeout at time=1788471166414 — 90003 ms after the request, i.e. exactly TIMEOUTS.VISION_MODEL (90000, packages/common-types/src/constants/timing.ts:22). So 85286 ms elapsed between a successful HTTP 200 arriving and the timeout firing. This is not a slow provider and not a network stall: the response came back in under five seconds and something after the fetch never finished consuming it.

HYPOTHESIS, code-read only, NOT runtime-confirmed — do not build on it before reproducing. PR 2299 made buildOpenRouterClientConfig attach the custom fetch to EVERY OpenRouter client, so response.clone() plus a json() parse now runs on every call rather than only on extras-bearing ones; the 2299 review flagged that widening at the time, and TASK-863 carries it as a non-blocking follow-up about log volume. A clone/consumer interaction over the response body would present exactly this way. The suggestive detail is that the SAME custom fetch completed normally on the tier immediately before (openrouter/auto, clone plus parse done inside ~5 s) — but that body was a small no-choices error object, where tier 3 would have carried a full description payload. So the shape to test is a LARGE body, not the fetch as such.

Fix shape: reproduce first, ship nothing before the observation. One diagnostic that would settle it — time the custom fetch's clone/parse separately from the caller's own body read, and log both, so the next occurrence attributes the 85 s to a specific consumer instead of to the invocation as a whole. If the clone is implicated, the options are to skip cloning when no extras are present (restoring the pre-2299 gating for the read path only), or to consume the clone without holding the original. If it is NOT the clone, the same instrumentation still narrows it to LangChain response handling, which is where to look next.

Note the timeout itself behaved correctly — 90 s fired at 90003 ms. The bug is the 85 s of nothing before it, not the timer.

Context for the other two tiers, which are NOT this bug and need no fix: z-ai/glm-5.3-flash returned a 400 naming its own content filter, and openrouter/auto returned a 200 with an error body that the 2299 surfacing correctly rendered as Gemini blocked the request: PROHIBITED_CONTENT. Both are ordinary content refusals on spicy artwork. They do raise a separate product question — the chain is deep but not diverse, three mainstream-filtered models, so for that class of image the first two will always refuse and the chain is effectively one deep. That is an owner call, not part of this task.

GROUNDING 2026-09-04, before any code. Two findings.

1. THE CLONE HYPOTHESIS IS FALSIFIED FOR THE LOCAL CASE. A standalone Node 24.11.1 probe mirrored the custom fetch's exact order — fetch, response.clone(), await clone.json(), then the caller's own await response.json() — against a local HTTP server returning a chat-completions-shaped JSON body at 50 KB, 500 KB, 2 MB and 8 MB. Worst case (8 MB): clone.json 48 ms, orig.json 15 ms, both lengths intact. Clone-then-parse of a large body is not an 85 s mechanism on this runtime. What the prod log actually proves is narrower than the description above says: the Custom fetch received response line fires when the HEADERS arrive (it reads response.status and response.headers, nothing from the body), so 4717 ms is headers-to-request, and the body is a separate event nothing logs.

2. THE CODE CANNOT CURRENTLY DISTINGUISH THE TWO REMAINING HYPOTHESES. Both trySurfaceOkErrorBody and tryRecoverErrorContent wrap the clone parse in a bare catch that returns null, so an AbortError thrown by clone.json() when the 90 s timer fires mid-body is swallowed, the original response is handed back, and the SDK's own body read then throws the AbortError the log shows. That sequence is consistent with (A) an upstream body stall — the provider or OpenRouter sent 200 headers early and the body never completed (whether OpenRouter emits headers before the upstream body completes on non-streaming requests is UNVERIFIED; not probed, would need a live call) — and with (B) a downstream consumer stall after a complete body. Only a timing line at body-complete separates them.

Fix shape, sharpened: ship the diagnostic as permanent observability (feat, not debug) in OpenRouterFetch.ts — one info line after a successful clone parse carrying elapsed ms since the fetch resolved and the parsed body length, and a warn in each catch carrying the error name and the same elapsed ms instead of swallowing silently. Unit test pins both lines (the existing JSON-parse-failure case is the fixture for the catch path). No behaviour change. On the next occurrence: a warn naming AbortError at ~85 s means (A), body never arrived; an info line followed by the gap means (B), look at LangChain/SDK response handling. Decide the real fix only from that observation.

STEP 1 SHIPPED — PR 2323, merged to develop at 7783c95fb. The custom fetch now reads the clone as text once for both inspections and logs Custom fetch body parsed with bodyMs (elapsed since the headers) and bodyChars, or Custom fetch body inspection failed with errName and bodyChars (a number when text arrived but did not parse, absent when the read itself rejected). No behaviour change; 32 cases in OpenRouterFetch.test.ts, full ai-worker suite green. This task is now a WATCH: the next vision-tier timeout in prod is read by those two lines on the tier that timed out. A warn naming AbortError with bodyChars absent at about 85 s after the headers is hypothesis A (the body never arrived — upstream or OpenRouter stall behind early 200 headers); a parsed line and then the gap is hypothesis B (a downstream stall after a complete body; look at LangChain/SDK response handling). Decide the fix from that reading, not before. Remaining open questions: whether OpenRouter sends 200 headers before the upstream body completes on non-streaming calls (unverified), and the owner-visible chain-diversity finding above, which is a product call.

Watch reading 2026-11-25 (lane B, prod ai-worker logs; not re-read by A): over 7 days and 4 prod deploys (11-20 to 11-25), zero "Custom fetch body inspection failed" lines and zero AbortError or category=timeout on any vision tier, while the diagnostic is live (positive control: 105 "Custom fetch" lines on deploy d2365964). No recurrence to read; stays a watch.
Deferred trigger: after:2027-03-15 — review horizon per TASK-1780; the event line (next post-headers vision timeout on either route) rides alongside.
[2026-12-18 watch-read, beta.260] Zero vision-tier timeouts in the window 20:20Z→02:52Z; positive control pass (19 z.ai-direct pre-headers lines, deploy 2d240a6d); the only vision failure a fast transient 429 (callSeq 489). The 30 pre-headers ~180s stalls are the TEXT/extraction lane — TASK-1779 series, absorbed by the busy-delay.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Watch reading 2026-12-13 (lane A, prod ai-worker logs, nine deployments d2365964 through b3def3ff, 11-24 to 12-13, filtered by message text: invocation failed / failed (attempt / Custom fetch body).

1. Early 200 headers are ROUTINE on OpenRouter, which answers the open question. Healthy calls log headers about 3 s after the request and Custom fetch body parsed with bodyMs 5499 to 32424 ms on vision-size bodies. The original 4717 ms Custom fetch received response line was headers only, never the body.

2. Hypothesis A is OBSERVED, but on the TEXT path, not vision. Four LLMInvoker openrouter/free timeouts (12-02 15:30, 12-12 04:40, 04:46, 04:51 UTC) each pair with a Custom fetch body inspection failed line 1 ms earlier: errName TimeoutError, bodyChars absent, bodyMs 287858 to 296965 (LLM_PER_ATTEMPT 300000 minus header latency). Headers arrived, the body never did. Zero unpaired OpenRouter-path timeouts, so no hypothesis B candidate. Filed as its own task (chat path).

3. No OpenRouter VISION body stall in the window (no inspection failed line in the 85 to 90 s band). The only two vision-tier timeouts went to z.ai DIRECT, which has no custom fetch (buildZaiCodingModel, services/ai-worker/src/services/ModelFactory.ts:516) and so no body timing: 12-13 05:30 z-ai/glm-5.4 (runtime-confirmed: invocation at time=1797139717026, AbortError at +90002 ms, zero Custom fetch lines in that window) and 11-27 03:41 z-ai/glm-5.3-flash (routing inferred from detectVisionProvider, ProviderRouter.ts:509; concurrent OpenRouter tiers blur that window).

Inference, not confirmed: the original 09-03 qwen tier timeout fits hypothesis A, given A is now observed on the same fetch. Next step: give the z.ai-direct client the same body timing, so the vision tiers that time out today are readable, and rename the headers log line so it says headers. No timeout or fix change before that reading.

Step 2 shipped 2026-12-14 (PR #2930, merge 3fb403745): z.ai-direct now logs 'z.ai-direct fetch received response headers', then 'z.ai-direct fetch body received' (bodyMs, bodyChars) or 'z.ai-direct fetch body read failed' (errName, bodyMs). Two review findings bear on reading this task (file services/ai-worker/src/services/modelFactory/bodyTimingFetch.ts): (1) no request-start line or headersMs, so a timeout BEFORE headers leaves zero lines, indistinguishable from the wrapper never being called; (2) no per-call token tying a headers line to its body line when z.ai calls overlap (thread a requestId-bound logger or a short per-call id). Next step: after a deploy carries 3fb403745, read the next z.ai vision timeout; if (1) or (2) blocks pairing it, ship them first.

- 12-14: Step 2b shipped in #2935 (merged 07:24 UTC): request line, headersMs, per-call callSeq + model on every line, pre-headers failure line. Next: after a release carries 3fb403745 + #2935, read the next z.ai vision timeout per callSeq (request-only = pre-headers stall; headers-no-body = body stall).

- 12-17: Watch FIRED and read per callSeq on prod deployment 02061776 (beta.259), full-retention sweep 12-14 15:22Z to 12-17 20:20Z. One z.ai vision timeout in the window: 12-15 22:02:36Z, z-ai/glm-5.4 tier 2, callSeq=151 — request sent at 22:01:06.236Z, then "z.ai-direct fetch failed before headers" elapsedMs=90001 errName=TimeoutError with NO headers line for that callSeq. Per the #2935 reading rule that is a PRE-HEADERS stall (z.ai never answered) — not the filed anomaly (85s of dead air AFTER a 200) and not the headers-no-body shape. The timeout behaved correctly (90001ms vs TIMEOUTS.VISION_MODEL 90000), the chain advanced and glm-5.3-flash served the description 25s later; the only residue was the 10-min negative cache on glm-5.4. The filed anomaly did not recur: every OpenRouter custom-fetch line in the window is healthy (body parsed, bodyMs within 20s) and every other z.ai-direct call completed with small headersMs/bodyMs. The sweep also surfaced an unrelated recurring pre-headers timeout series on the extraction path — filed as TASK-1779. No code change follows from this occurrence; the task stays a watch for the ORIGINAL post-headers signature on either route.

2026-12-22: priority high to medium. Reason: the fix or diagnostic for this card has already shipped, and only the dated watch above remains, so there is no work to order among the highs. If the watched failure recurs, set it back to high and To Do. (The fleet backlog lint refuses a Deferred card at high.)
<!-- SECTION:NOTES:END -->
