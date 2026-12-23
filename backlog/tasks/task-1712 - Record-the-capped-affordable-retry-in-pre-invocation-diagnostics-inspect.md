---
id: TASK-1712
title: Record the capped affordable retry in pre-invocation diagnostics (/inspect)
status: To Do
assignee: []
created_date: '2026-12-09T00:30:23Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1684000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 mode contract GAP (round-2 nit 7). Diagnostics record the first attempt config only, so a capped reply is invisible in /inspect.
What: record the retry maxTokens and clamped thinking level in the diagnostic payload.
Acceptance: /inspect shows the capped budget on a retried turn; test pins it.
<!-- SECTION:DESCRIPTION:END -->
