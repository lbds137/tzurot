---
id: TASK-1560
title: z.ai prompt-cache hit rate roughly halved since the August baseline
status: To Do
assignee: []
created_date: '2026-11-26T13:06:00Z'
updated_date: '2026-12-11T01:26:30Z'
labels:
  - area:ai-worker
  - size:M
  - state:observable
dependencies: []
priority: medium
ordinal: 1554000
blocked_on:
  - event:"post-deploy <2m hit-rate bucket reading (fix 55ccb65af on develop 12-09; live since beta.257 2026-12-10 01:28Z)"
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: zai-coding is 174 of 206 prod calls (11-19 to 11-26). It is the flat-rate plan, so a miss costs no dollars (doc-17 Phase 3 deferral); the cost is latency (an uncached prefix is processed in full) and possibly plan-quota headroom (whether cached tokens count less against the plan quota is unverified). Measure the latency effect before sizing the fix. The doc-17 gap-bucket reading of prod diagnostic rows (same definition as the doc-17 August table: same-channel gap, hit = cachedPromptTokens > 0) shows zai-coding hit rates of <2m 39.1% (Aug 76.2%), 2-10m 33.3% (Aug 63.3%), 10-30m 16.7% (Aug 35.0%), 30m-2h 0% (Aug 18.8%).

Candidates (unverified): (1) a prompt section added since August rendering ahead of the history messages and changing per turn (e.g. 3de3fa4cf recent_days, 2b72670c8 voice_anchor); (2) the Phase 2 real-messages switch (6c133831c, ON since 09-08) changed where the cut lands; (3) the GLM model change (#2795) or a z.ai-side cache change. Narrow with pnpm ops cache:prefix-diff --env prod on the busiest channel (TASK-643 limits depth selection).

Acceptance: the cause named with prefix-diff evidence, and either a fix with a post-deploy reading of the <2m bucket or a recorded reason the drop is provider-side.

## Investigation (2026-12-02, prod llm_diagnostic_logs 11-25..12-02 n=186 / 125 zai-coding + usage_logs 60d)

### 1. System prompt is NOT the cause
- `pnpm ops cache:prefix-diff --env prod --channel 1498247824662335608 --limit 15` reported 13/13 consecutive pairs IDENTICAL on the system prompt.
- Across all 71 same-(channel, personality) zai-coding pairs with gap <30m, `messages[0]` (system) was byte-identical in 65/71 (91.5%); the 6 diffs were all `S1 participants` (roster changes). `recent_days` and `voice_anchor` render in the volatile user-message prefix after history, not ahead of history.
- Tooling gap filed as `TASK-1630`: `cache:prefix-diff` only compares `messages[0]` and misses history-message divergences under `realMessagesEnabled`.

### 2. Latency effect (measured)
- 7d `llm_diagnostic_logs`: `glm-5.3-flash` hit med 51.5s / avg 49.8s vs miss med 61.3s / avg 64.3s (~10-14s faster); `glm-5.4` hit med 43.9s / avg 47.1s vs miss med 52.6s / avg 62.3s (~9-15s faster).
- 30d `usage_logs` at 50k+ prompt tokens: `glm-5.3-flash` hit avg 76.9s vs miss 140.6s; `glm-5.4` hit avg 53.5s vs miss 133.0s.

### 3. Two distinct causes

**Cause A — Provider-side (z.ai) cliff starting 2026-11-26T17:27Z (dominant):**
- Daily `usage_logs` hit rate on `zai-coding`: 11-21 13.0% (3/23), 11-22 46.7% (7/15), 11-23 29.4% (5/17), 11-24 0% (0/20), 11-25 16.1% (9/56), 11-26 14.3% (10/70, last hit at `2026-11-26T17:26:58Z`), then **0/53 (0.0%)** across 11-27..11-30 (`glm-5.3-flash` 0/33, `glm-5.4` 0/20).
- No prod deploy occurred between the last hit (`11-26 17:26Z`) and the subsequent misses (`beta.251` shipped `11-26 05:28Z`, 12h before the last hit; `beta.252` shipped `11-27 21:03Z`, 27h after hits stopped).
- Controlled on byte-identical `ALL_SHARED_SAME` pairs (same channel+personality+model, gap <30m, every message in `messages[0..L_old-2]` byte-identical): before `11-26 17:27Z` **6/9 (66.7%)** hit on `glm-5.3-flash` (3 misses were `glm-5.4`); after `11-26 17:27Z` **0/14 (0.0%)** hit, including identical-prefix pairs at 36s (`glm-5.3-flash`, 29.8k tok), 54s (`glm-5.4`, 12.0k), 60s (`glm-5.4`, 12.2k), 125s, 133s, 174s, 183s, 204s, 214s, 249s.
- Overall 30d `glm-5.4` hit rate is 3/66 (4.5%, all 3 on 11-26 at >=43.8k prompt tokens); `glm-5.3-flash` hit rate scales strongly with prompt size (2.9% at 10-20k, 8.5% at 20-32.7k, 27.1% at 32.7-50k, 25.7% at 50k+).

**Cause B — Tzurot-side history prefix cache buster (48/71 <30m pairs diverged inside `messages[1..N-2]`):**
- **`quoted_message_tag_churn`: 20/71 (28%) — #1 Tzurot-side fix target.** `fromStoredReference` (`services/ai-worker/src/services/prompt/storedReference.ts:231`) and forwarded history quotes (`services/ai-worker/src/jobs/utils/conversationUtils.ts:218`) call `promptTime()` -> `formatPromptTimestamp()`, which appends a relative delta (`• N minutes ago`) and drops time at 7d. `QuoteFormatter.ts:283` assumed quotes are volatile-tier only, missing that `<quoted_messages>` inside history messages and `<prior_conversations>` (`msg[1]`) sit in frozen H-tier prefix. Every passing minute mutates `t="..."` in old history messages and busts the prefix cache across ALL providers (OpenRouter/Anthropic and z.ai).
- Secondary history churners in the remaining 28/71: `history_window_eviction` (13/71), `system_prompt_participants` (6/71), `image_description_or_merge_change` (6/71, already tracked in `TASK-1523`), `reactions` (2/71), edited message (1/71).

### Fix shape (next step)
- Add an absolute-time helper (e.g. `absolutePromptTime` wrapping `formatAbsoluteTimestamp`) in `services/ai-worker/src/services/prompt/RenderableReference.ts` and use it for history-tier quotes: `fromStoredReference` (`storedReference.ts:231`) and forwarded history quotes (`conversationUtils.ts:218`). Keep live volatile-tier `<contextual_references>` (`ReferencedMessageFormatter.ts:487`) on `promptTime` (`formatPromptTimestamp`).
- Sweep stale comments claiming all `<quote>` timestamps are volatile-tier (`QuoteFormatter.ts:282-284`, `storedReference.ts:189`, `xmlMetadataFormatters.ts:56`, `RenderableReference.ts:73,119`) and update/add unit tests pinning byte-stability across advancing clocks (`vi.useFakeTimers`).
- Record the z.ai provider-side cliff + `glm-5.4` evidence in `doc-17` and close TASK-1560 once the history-quote fix ships (with post-deploy check / provider-side cliff recorded).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Status 2026-12-09: history-quote fix shipped on develop as 55ccb65af (stops history-quote timestamps churning the prompt prefix). Still open: acceptance requires a post-deploy reading of the <2m hit-rate bucket, which has not been taken yet.
<!-- SECTION:NOTES:END -->
