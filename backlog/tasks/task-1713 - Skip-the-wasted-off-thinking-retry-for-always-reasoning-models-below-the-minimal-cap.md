---
id: TASK-1713
title: >-
  Skip the wasted off-thinking retry for always-reasoning models below the
  minimal cap
status: To Do
assignee: []
created_date: '2026-12-09T00:30:50Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1685000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 round-4 finding 5. With thinking unset and 1024 <= N < 6144, clampThinkingForBudget returns off; an always-reasoning model likely 400s on that, wasting a round trip before the demote-this-turn path.
What: leave unset thinking unset (or skip the retry) when the model reasons and N is below the minimal cap.
Acceptance: test shows no off retry for that band.
<!-- SECTION:DESCRIPTION:END -->
