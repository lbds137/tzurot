---
id: TASK-1852
title: Decide whether every character reads its own older memories as summaries
status: To Do
assignee: []
created_date: '2026-12-22T04:22:21Z'
labels:
  - area:ai-worker
  - size:M
  - state:owner
dependencies: []
priority: high
ordinal: 1813000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the This Channel setting turned on in prod on 2026-12-21 covers chat history only. A character reads its OWN recalled memories as summaries only when its slug is on archiveSplitRenderPersonalities (services/ai-worker/src/services/factRetrievalHelper.ts, stampArchiveRenderMode). 17 characters are listed. For all the others, long-term memories still arrive as full past replies.

Owner question: Should every character read its own older memories as summaries, as chat history now does?
Recommendation: Try it on Lilith first, then decide for everyone. Summaries lost about 18 points of correctness against full text in the recorded eval (CURRENT.md, TASK-1038), so the gain in voice has to be seen before all characters pay that.

Measured in prod 2026-12-21, counts only (rows with no current-version summary; average summarizer call 1,610 tokens in and 93 out over 18,782 calls):
- Lilith, memories used in the last 30 days: 1,776 of 1,952. About 3.0M tokens.
- All characters, used in the last 30 days: 5,173 of 6,313. About 8.8M tokens.
- All characters, every memory: 45,207 of 49,399. About 77M tokens.
Against a z.ai plan week of roughly 3 to 5 billion tokens (estimate, calibrated 12-18) that is about 0.1, 0.2 to 0.3, and 1.5 to 2.6 percent. At archiveSummaryDailyCap 2000 it is 1, 3 and 23 days.

Order: (1) TASK-1850 first, because a new ARCHIVE_SUMMARY_PROMPT_VERSION makes every older summary stale; (2) pre-warm with pnpm ops memory:summarize, Lilith first, after the z.ai week resets on 2026-12-24; (3) flip. Flipping before the pre-warm shows an unsummarized own memory as a 700 character excerpt (MemoryNoteSplitRender.ts, MEM-ARCH-038).

Related: TASK-1763 slice 4 replaces the lists with a per-character switch, so the flip may land there. TASK-1847 and TASK-1849 cover chat history.

Acceptance: the owner ruling is recorded here, and if yes the chosen characters have current summaries before the flip.
<!-- SECTION:DESCRIPTION:END -->
