---
id: TASK-1926
title: Sticker descriptions are paid by the bot, with a daily limit
status: To Do
assignee: []
created_date: '2026-12-24T01:32:07Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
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
<!-- SECTION:DESCRIPTION:END -->
