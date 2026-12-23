---
id: TASK-1779
title: >-
  Fact extraction dead: every system-key glm-5.3 call times out pre-headers at
  180s, batches skip at the busy-cycle cap
status: Done
assignee: []
created_date: '2026-12-17T22:24:03Z'
updated_date: '2026-12-23T10:46:35Z'
labels:
  - area:ai-worker
  - size:M
  - state:owner
dependencies: []
priority: high
ordinal: 1742000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: runtime-observed on prod ai-worker deployment 02061776 (beta.259). 79 z.ai-direct fetch failed-before-headers lines, model glm-5.3, elapsedMs=180000 errName=TimeoutError, from 2026-12-14 17:28Z to 2026-12-17 10:35Z. FactExtractionSetup classifies each as busy (provider busy — delaying remaining batch), backs off 30 min per cycle, and the per-job busy-cycle cap was reached 2026-12-17 10:35Z: Extraction batch exceeded the busy-cycle cap — skipping it (episodes stay eligible for a future backfill re-run). Busy lines also exist on the previous beta.258 deployment from 2026-12-13 20:46Z, so the outage predates the beta.259 release; beta.259 changed only the z.ai transport observability (bodyTimingFetch), no extraction logic.

Evidence the endpoint is healthy for other callers: 186 bare glm-5.3 z.ai-direct calls succeeded in the same window, 45 of them within 2 min of a failure and 22 inside the deepest continuous failure stretch (2026-12-16 12:00-18:00). Extraction calls run on the system ZAI_CODING_API_KEY; the interleaved successes are user BYOK callers. Zero successful extraction batches since at least 2026-12-13 evening — user-visible memory degradation.

Open discriminator: system-key account state vs poison request shape. A direct probe of the system key (one 5-token call, script ready) was blocked by the session permission classifier; not retried.

Owner question: does the z.ai coding-plan account behind the bot system key need attention (credits/quota/account state), and may the probe line be run to discriminate if the dashboard looks fine?

Recommendation: check the z.ai plan dashboard for the system key first; if the account looks healthy, run the probe (docs/local/zai-key-probe.ts via ops run) — a hang confirms the key, a fast 200 points at the extraction request shape. Episodes are recoverable via backfill re-run, so no data is lost while this waits.

PROBE RESULT 2026-12-17 (owner-approved in this pane after the classifier block): the prod system key is HEALTHY — one 5-token chat completion on ZAI_CODING_API_KEY (prod ai-worker service scope) returned STATUS=200 elapsedMs=2187 finish=length. The key/account hypothesis is dead; the extraction request shape or payload is the remaining suspect. Caveat kept honest: the probe ran ~7h after the last failure (no extraction calls in flight — batches skip at cap), so it proves the key serves now, not during every outage minute — but a persistent account-level failure would still hang or 429, so the weight moves firmly to the shape. Next step: a second probe arm with a large (~50k char) prompt on the same key (hang → size is the discriminator; fast → the params), the extraction call site read to replicate its exact params, then reproduce against the actual pending batch.

ARM (a) RESULT 2026-12-17 (docs/local/zai-key-probe-arm-a.ts, same key-injection pattern): SIZE AND PARAMS EXONERATED on a healthy minute. A1 medium (~5k chars, minimal params): STATUS=200 headersMs=1726 finish=length, 1082 prompt tokens. A2 large (~50k chars, 10146 prompt tokens) + the extraction call's exact wire shape (temperature 0, response_format json_object, max_tokens 32768, stream false — replicated from invokeSystemModel → createChatModel, systemModelCall.ts:103; appTitleSuffix confirmed OpenRouter-only so no attribution headers on the z.ai-direct path): STATUS=200 headersMs=14738 finish=stop, 1181 completion tokens. Neither prompt size nor the extraction params stall the endpoint pre-headers. Remaining suspects, in order: (1) a time-correlated server-side condition on the account during 12-13 20:46Z→12-17 10:35Z that has since cleared (probe minutes are healthy, outage minutes unobservable — no extraction calls in flight since the cap skip); (2) something in the REAL batch payloads (verbatim interaction texts — pathological content, encoding) that synthetic prose does not reproduce. Arm (c) settles (2): the skip line carries jobId=0f1ee037-32b6-557f-9d33-b4b0fd9c5a90 remaining=6, so the real batch's sourceMemoryIds are recoverable from the BullMQ job data (prod Redis) and the prompt rebuildable via buildExtractionPrompt — real conversation text stays in memory only, never printed or written to disk; metadata-only output.

RE-RUN RESULT 2026-12-17 (Lila ruled out a hand-built probe with real payloads — her rule: only her own conversations go into probes — and picked "re-run the backlog" through the bot's normal extraction path; approved in-pane via AskUserQuestion after the classifier blocked the prod enqueue): TRANSPORT RECOVERED but extraction STILL writes nothing. The re-run (39 windows over the 121 outage-window uncovered episodes, enqueued through the sanctioned backfill payload shape at 22:55:50Z) shows responses arriving fine now — 200, headers at ~142s for large batches (generation time, non-streaming), body ~25ms — but the response schema's facts cap (extractionPrompt.ts:31, z.array(extractedFactSchema).max(10), unchanged since shadow-mode 3c0c6fb91) rejects any response over 10 facts WHOLESALE: safeParse fails, parseResponse returns null, nothing written, job completes. The tuned prompt actively encourages splitting into more facts and never states the cap — prompt and response contract disagree. Evidence: window 0ab28f66/aff280f5 returned a 68,484-char JSON → "Extraction response failed schema — skipped" issues=[{path:[facts],code:too_big,maximum:10}]. First beta.258 schema-fail: 12-13 20:48Z, two minutes after the outage's first busy line (20:46Z) — same-moment onset suggests one server-side change (longer generation crossing the 180s timeout on big batches AND richer outputs crossing the cap); pre-outage occurrence untestable (no transport instrumentation before beta.259; beta.258 retention starts 12-13 evening). The 180s hang signature fired once mid-re-run — persists intermittently. Follow-up filed as TASK-1781 (the cap fix); the durable-fix question Deck flagged (should a busy-cap skip trigger a sooner backfill than passive skip-covered eligibility) rides here for the post-fix design pass.
[2026-12-18] TASK-880's watch-read attributes the pre-header stalls to this series: 30 ~180s stalls on the TEXT/extraction lane in the 20:20Z→02:52Z window, absorbed by the busy-delay; the vision lane was clean on beta.260.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Closed 2026-12-23 on read-only prod evidence. The four ai-worker deployments since the TASK-1781 fix (2026-12-18 00:59Z to 2026-12-23 07:32Z) logged 84 completed extraction groups, 677 facts written, 0 busy-cap skips, 0 schema failures, 0 non-JSON responses. The 180 s timeouts still happen: 31 busy delays (30 timeout, 1 rate_limit), highest busyCycles 13 of the 48 allowed, so the delay absorbs them. All 33 groups still pending since 12-18 hold 1 to 5 episodes, below the threshold of 6. Both owner questions were answered on 2026-12-17. Older uncovered episodes have their own card.
<!-- SECTION:NOTES:END -->
