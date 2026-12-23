---
id: TASK-1760
title: >-
  OpenRouter chat calls stall about 297 s after early 200 headers: the body
  never arrives, so the reply waits out LLM_PER_ATTEMPT
status: To Do
assignee:
  - tzurot
created_date: '2026-12-14T04:31:23Z'
updated_date: '2026-12-17T20:11:00Z'
labels:
  - area:ai-worker
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1725000
blocked_on:
  - event:"a week of beta.259 free-route stream logs (~2026-12-21), then release 2"
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: runtime-observed in prod. Four LLMInvoker openrouter/free attempts (12-02 15:30, 12-12 04:40, 04:46, 04:51 UTC) got HTTP 200 headers within seconds, then the body never completed. Each pairs with a Custom fetch body inspection failed line 1 ms before the timeout: errName TimeoutError, bodyChars absent, bodyMs 287858 to 296965 (LLM_PER_ATTEMPT 300000, packages/common-types/src/constants/timing.ts:38, minus header latency). The retry then succeeded, but the user waited 5 to 8 minutes (totalTimeMs 465940 and 318271 on two of the jobs). Same mechanism as TASK-880 hypothesis A, on the chat path, read by the diagnostic TASK-880 step 1 shipped (PR 2323).

What: decide how to cut a body stall short without cutting a legitimately long generation (healthy openrouter/free attempts in the same window ran up to 230369 ms). Open question that decides the shape, unprobed: does OpenRouter send keepalive bytes (whitespace) on a non-streaming body while the upstream generates? If yes, a no-progress watchdog on the body cannot see a stall and the lever is elsewhere (streaming, or a per-route deadline). If no, a byte-progress idle timeout in the custom fetch (services/ai-worker/src/services/modelFactory/OpenRouterFetch.ts) can abort early and hand off to the retry ladder. Probe first, with a free model, before any code.

Acceptance: the probe result is recorded here; a body that stalls after headers is abandoned well before 300 s on the next occurrence (log reading), while long healthy generations still complete; any timeout change goes to the owner first.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Probe 2026-12-14 (openrouter/free, 6000 max_tokens long-story prompt, Node fetch reading the body chunk by chunk):
- NON-streaming: OpenRouter DOES send keepalive bytes. Headers 200 at 3.2 s, then an 11-byte whitespace chunk (newline, 9 spaces, newline) every ~3.0 s; 107 of them, zero content, until the client aborted at 320 s. So a byte-progress idle timeout in OpenRouterFetch.ts cannot see a stall. Whether that run was a stall or a slow generation is NOT known (the streamed twin below took 266 s; non-streamed, the two look identical).
- NON-streaming completion shape (two short-prompt runs, 150 words, both served by recursive/flint-v1.1:free): 9 and 20 whitespace keepalive chunks, then the whole JSON (4.2 to 4.4 kB) in ONE non-whitespace chunk at 26.6 s and 65.7 s. So an idle-on-non-whitespace timeout on a non-streamed body is a total deadline in disguise.
- STREAMING, long prompt: content from 0.6 s, [DONE] at 266 s, max gap between content chunks ~22 s (upper bound: the probe classifier splits on network chunks), plus ": OPENROUTER PROCESSING" SSE comments as keepalives. Four short streamed runs completed in 3 to 41 s (models flint-v1.1:free, muse-ember-1.1:free); time-to-first-content was NOT measured (the probe regex failed on 3 of 4).
- Untested premise for any watchdog: that the prod 297 s attempts were not generating. If they were long generations, content would flow and an idle-on-content watchdog would never fire. Streaming is therefore also the diagnostic. The threshold that matters is time to FIRST data event (a queued upstream sending only keepalive comments looks like a stall), and it is unmeasured.
- Shape candidates: (A) stream through LangChain; (B) stream upstream inside the custom fetch and hand LangChain a reassembled body; (C) a per-route deadline (healthy free attempts ran to 230 s, so little headroom). Scope question: the path is shared by paid and BYOK routes, where an abort-and-retry of a slow live generation bills twice.
- Sizing (Explore read of ai-worker + installed @langchain/openai 1.8.5 source, not run): engineering pick is (B). Under (A) the OpenRouterFetch.ts body rewrites stop applying (trySurfaceOkErrorBody's 200-with-error surfacing, tryRecoverErrorContent), and __raw_response reasoning extraction (extractOpenRouterReasoning.ts:116), usage (needs include_usage), finish_reason "error" retry (LLMInvoker.ts:600) and readRoutedModel.ts:19 all become unverified. Under (B) every LangChain-side read is untouched if the reassembled body is a faithful chat.completion with content-type application/json (recoverResponse gates on it, OpenRouterFetch.ts:661). (B) obligations: convert mid-stream SSE error events to the 200-with-error JSON shape trySurfaceOkErrorBody expects; keep message.reasoning, reasoning_details, provider, model, usage (send stream_options include_usage); decide what parseClonedBody's bodyMs now measures; the watchdog gets its own abort controller and error classification (LLM_PER_ATTEMPT is a LangChain call option turned into init.signal, LLMInvoker.ts:572-576, and stays the outer cap). Likely size:L with a mode contract (02-code-standards).
- OWNER RULING (Lila 2026-12-14, AskUserQuestion): free routes only (openrouter/free and :free models; paid and BYOK untouched, so no double billing), abort when no real text arrives for 60 s (covers time-to-first-text too), and log time-to-first-text and max content gap per call so prod data can tighten N or widen scope later. Shape (B) is the engineering pick.
- ENGINEERING REFINEMENT (driver call, prompted by a Deck relay whose quoted owner question its own relay-ruling check could NOT verify; more conservative than the ruling, owner may override): progress = any non-whitespace delta, reasoning deltas included (free GLM-class thinking models must not be aborted mid-reasoning; paid z.ai GLM replies taking minutes are normal, per Deck, which supports keeping paid out); time to first progress gets its own 120 s budget; 60 s stays for gaps between progress events; log both per call WITH the model. Deferred, trigger = one week of prod logs: if a free model regularly passes 120 s to first progress, exempt that model or raise its budget rather than aborting it on every attempt; also revisit the 60 s gap.
- OWNER RULING 2 (Lila 2026-12-14 ~00:45, AskUserQuestion, after asking whether this degrades free users): LOG-ONLY FIRST. Release 1 streams internally on free routes (shape B) and logs per call: model, time to first progress, max gap between progress events, total; NO aborts. After a week of prod logs, a small follow-up PR turns the cut on with thresholds set from that data (60/120 s are the starting proposal, not settled). The watchdog code may ship dormant behind a constant only if its tests pin the dormant state.
- Grounding for the spec (12-14): isFreeModel at packages/common-types/src/constants/ai.ts:937; OpenRouterFetch.ts is 380/400 ESLint lines, so the SSE reassembler + watchdog go in a NEW sibling module (e.g. modelFactory/openRouterStreamReassembly.ts + test); request injection is injectOpenRouterParams (OpenRouterFetch.ts:331, serializes init.body at :324), so the stream rewrite runs after injection; per-attempt timeout is TimeoutError from common-types/utils/errors (LLMInvoker.ts:282, classified TIMEOUT by parseApiError per the :275 comment), so the watchdog should throw that class to stay on the retry ladder.
- Probe 2 (2026-12-14 ~01:45, streamed, include_usage, openrouter/free routed to recursive/flint-v1.1:free): first reasoning delta 5.3 s, first content 63.5 s, max gap between progress events 21.8 s, [DONE] 67.4 s; reasoning arrives as delta.reasoning plus delta.reasoning_details fragments ({type reasoning.text, text, format, index}) merged by index; the usage chunk is the last data chunk, with non-empty choices. A 4xx (404 guardrail, 429) to a stream:true request comes back application/json. Confirms reasoning must count as progress: a content-only watchdog at 60 s would have cut this healthy call. Release 1 design: lazy synthesized body (fetch resolves at headers; abort stays a body-read error); free-route scope includes vision and background calls.

12-15 Deck (fleet CLAIM-STALE): set back to To Do while Tzurot is parked; waiting on event: a week of beta.259 free-route stream logs (~12-21), then release 2 (per roles/tzurot.md).

Review leftovers that belong to this task (read against the code 2026-12-17, still open then):
- L020.1 body timing fetch: Assert the 'body received' line after release() in the headers-before-body test, and enumerate the logger mock exports. [bodyTimingFetch.test.ts:137-169 headers test ends after release()+settle() without asserting the body line landed; the logger mock at :21-31 spreads actual — sibling OpenRouterFetch.test.ts:37-45 spreads actual too]
- L022.1 body timing fetch: When writing the threshold rationale, state that whitespace-only deltas are excluded from progress (a \n-keepalive stream reads as silent). [openRouterStreamReassembly.ts:326-328 gates recordProgress() on assembler.add's delta; no threshold-rationale comment exists yet — the cut is TASK-1760's open remaining work]
- L024.1 body timing fetch: Add an onRelease (enqueue vs error) variant of gatedResponse() and use it in the body-read-fails test. [bodyTimingFetch.test.ts:186-203 'body read fails' test still builds the gated erroring stream inline; gatedResponse (:43-56) has a single fixed shape with no onRelease variant]
<!-- SECTION:NOTES:END -->
