---
id: TASK-1713
title: >-
  Skip the wasted off-thinking retry for always-reasoning models below the
  minimal cap
status: Merged
merged_into: TASK-1890
assignee: []
created_date: '2026-12-09T00:30:50Z'
updated_date: '2026-12-23T06:38:29Z'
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

Folded into TASK-1890 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1890 tracks it.
<!-- SECTION:DESCRIPTION:END -->
