---
id: TASK-1762
title: Vision fallback loop logs no line naming the tier that served an image
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-14T04:39:47Z'
updated_date: '2026-12-14T05:29:20Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1726000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the TASK-1522 watch (prod logs 11-24..12-14) could only infer that walks past the z.ai tiers succeeded, from the absence of a "Vision fallback chain exhausted" line, because describeImageWithFallback.ts logs only failures (advancing / terminate / exhausted). Searched services/ai-worker/src/services/multimodal/ for success-shaped messages (succe|descri|served|complet; positive control: matched the cached-description lines): none names the serving tier. Every future vision watch has the same blind spot.

What: one info line on success in the fallback loop with attachmentId, the serving model, its tier index, and the key source (user/system). No content, no filename.

Acceptance: a unit test pins the line and its fields; a prod read can tell which tier served an image.
<!-- SECTION:DESCRIPTION:END -->
