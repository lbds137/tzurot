---
id: TASK-1737
title: Make the release Step 0 appraisal a hard check before the cut question
status: To Do
assignee: []
created_date: '2026-12-10T01:33:13Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1707000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the 12-09 Haiku run asked the cut AskUserQuestion without the Step 0 risk and coverage appraisal (Deck finding d).

What: a mechanical gate (hook or release:cut precondition) that refuses the cut ask until the appraisal content exists for this version.

Acceptance: the cut ask without an appraisal is refused; with one it proceeds.
<!-- SECTION:DESCRIPTION:END -->
