---
id: TASK-1926
title: Sticker descriptions are paid by the bot, with a daily limit
status: To Do
assignee: []
created_date: '2026-12-24T01:32:07Z'
updated_date: '2026-12-24T19:37:09Z'
labels:
  - area:ai-worker
  - size:M
  - state:dependent
dependencies: []
priority: medium
ordinal: 1885000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: doc-55 decided that a sticker description, which everyone shares, is paid by the bot. In practice the gateway queues an image description job first, and services/ai-worker/src/jobs/ImageDescriptionJob.ts has no sticker handling, so the first sender pays and the vision model of that character writes the shared text.

What: owner ruling 2026-12-23: "I pay, with a limit". Apply the same change MultimodalProcessor.ts makes (asInstanceFundedAuth and the operator vision model) in the job path, through one shared helper. Add a small daily limit, reusing the counter in VisionFallbackQuota.ts; past it, use the plain fallback. Take the limit from real counts and name it, with the counts, in the PR. No table holds those counts; the log line "Vision fallback tier served the description" is the only source found. Do TASK-389 first or together: descriptions live in a 1-hour cache today, so one sticker is described many times.

Acceptance:
- A test shows a sticker in the job path uses the system key and the operator model, and an ordinary image still uses the key of its sender.
- A test shows the plain fallback past the daily limit.
- The PR states the limit and the counts behind it.

Counts taken 2026-12-24 from the prod ai-worker logs (read-only, the "tier served" line, three deployments):
- 2026-12-20 23:11Z to 12-22 18:27Z: 622 descriptions served, 193 of them paid (fromCache=false).
- 2026-12-22 18:27Z to 12-23 14:07Z: 204 served, 75 paid.
- 2026-12-23 14:07Z to 12-24 08:10Z: 48 served, 32 paid.
- Together about 300 paid in about 3.4 days, so roughly 90 a day for ALL images. That is a ceiling for stickers, not the sticker count: the line does not say whether the image was a sticker.
- First step: add an isSticker field to that log line, ship it with the next ai-worker change, and take the limit from a few days of it.
- The counter is services/ai-worker/src/services/VisionFallbackQuota.ts (100 per user per UTC day, fails open). It counts per user; a sticker limit for the whole bot needs its own key.

2026-12-24: the first step shipped to develop in PR 3086 (isSticker on the "tier served" line). Next: a few days of prod logs after the release that carries it. How to count:
- Paid sticker descriptions are the lines with isSticker true and fromCache false.
- Only successes are counted. A paid attempt that fails is logged on other lines (the exhausted-chain warning and the per-tier failures), which do not carry isSticker. Add it there in the main change, so the limit covers spend and not only served descriptions.
<!-- SECTION:DESCRIPTION:END -->
