---
id: TASK-1779
title: >-
  Fact extraction dead: every system-key glm-5.3 call times out pre-headers at
  180s, batches skip at the busy-cycle cap
status: To Do
assignee: []
created_date: '2026-12-17T22:24:03Z'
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
<!-- SECTION:DESCRIPTION:END -->
