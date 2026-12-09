---
id: TASK-1723
title: Fix stale contextLength comment in ModelCapabilityChecker
status: Done
assignee: []
created_date: '2026-12-09T04:11:15Z'
updated_date: '2026-12-09T17:20:28Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1695000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the comment above the contextLength line in resolveFromRedis says "missing or non-numeric". TASK-1690 makes zero also resolve to unknown, so the comment is now wrong. What: reword it to cover zero and non-numeric; fold into the TASK-1690 patch when its runner result is checked, or do it inline if that patch is discarded. Acceptance: comment matches the guard; no other change.
<!-- SECTION:DESCRIPTION:END -->
