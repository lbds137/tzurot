---
id: TASK-1760
title: >-
  OpenRouter chat calls stall about 297 s after early 200 headers: the body
  never arrives, so the reply waits out LLM_PER_ATTEMPT
status: To Do
assignee: []
created_date: '2026-12-14T04:31:23Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1725000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: runtime-observed in prod. Four LLMInvoker openrouter/free attempts (12-02 15:30, 12-12 04:40, 04:46, 04:51 UTC) got HTTP 200 headers within seconds, then the body never completed. Each pairs with a Custom fetch body inspection failed line 1 ms before the timeout: errName TimeoutError, bodyChars absent, bodyMs 287858 to 296965 (LLM_PER_ATTEMPT 300000, packages/common-types/src/constants/timing.ts:38, minus header latency). The retry then succeeded, but the user waited 5 to 8 minutes (totalTimeMs 465940 and 318271 on two of the jobs). Same mechanism as TASK-880 hypothesis A, on the chat path, read by the diagnostic TASK-880 step 1 shipped (PR 2323).

What: decide how to cut a body stall short without cutting a legitimately long generation (healthy openrouter/free attempts in the same window ran up to 230369 ms). Open question that decides the shape, unprobed: does OpenRouter send keepalive bytes (whitespace) on a non-streaming body while the upstream generates? If yes, a no-progress watchdog on the body cannot see a stall and the lever is elsewhere (streaming, or a per-route deadline). If no, a byte-progress idle timeout in the custom fetch (services/ai-worker/src/services/modelFactory/OpenRouterFetch.ts) can abort early and hand off to the retry ladder. Probe first, with a free model, before any code.

Acceptance: the probe result is recorded here; a body that stalls after headers is abandoned well before 300 s on the next occurrence (log reading), while long healthy generations still complete; any timeout change goes to the owner first.
<!-- SECTION:DESCRIPTION:END -->
