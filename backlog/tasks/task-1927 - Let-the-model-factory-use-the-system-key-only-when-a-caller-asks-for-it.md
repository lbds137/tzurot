---
id: TASK-1927
title: Let the model factory use the system key only when a caller asks for it
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T01:32:27Z'
updated_date: '2026-12-24T06:54:19Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1886000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/ai-worker/src/services/ModelFactory.ts fills in the system OpenRouter key for any call without a key, whatever the model. No current path misuses that (read, not run), but the rule that a paid model never runs on the system key is kept only by each caller. The z.ai builder in the same file already throws on a missing key.

What: allow the system key when the model is free, or when the caller passes an explicit marker that the bot pays (the invokeSystemModel callers and stickers). Otherwise throw, as the z.ai builder does. List every caller of createChatModel again before building.

Acceptance: one test per arm (free model, marked call, unmarked paid call throws), and every existing system-paid caller passes the marker.
<!-- SECTION:DESCRIPTION:END -->
