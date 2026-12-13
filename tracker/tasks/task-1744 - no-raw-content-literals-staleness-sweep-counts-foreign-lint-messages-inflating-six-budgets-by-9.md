---
id: TASK-1744
title: >-
  no-raw-content-literals staleness sweep counts foreign lint messages,
  inflating six budgets by 9
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-13T14:53:34Z'
updated_date: '2026-12-13T21:15:55Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1711000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the raw-content allowlist live staleness sweep (packages/tooling/src/eslint/raw-content-allowlist.test.ts) counts every Linter message, so eslint-disable comments naming rules the bare Linter lacks ("Definition for rule ... was not found") and unused-directive messages count as violations. Six budgets read high by 9 total, and each inflated slot is headroom for new raw copy. Measured with the built rule during TASK-1643 slice 1: channel/browseHelpers.ts 1 to 0, character/browseHelpers.ts 1 to 0, character/dashboardActions.ts 10 to 7, character/view.ts 3 to 2, memory/batchDelete.ts 5 to 3, memory/detailActionRouter.ts 1 to 0 (all under services/bot-client/src/commands/).

Also: three services/bot-client/src/services/character/* entries in raw-content-allowlist.ts are inert (the rule scopes to the commands/ marker, so it never sees them), yet the comment near line 82 says the rule lints all of src/; they pass the sweep only because it lints them under a commands/ probe path.

What: filter the sweep by ruleId as entity-glyph-allowlist.test.ts does; shrink the six budgets and lower the ceiling pin; remove the inert entries or fix the scope claim.

Acceptance: sweep counts only the rule own messages; budgets equal actual; no allowlist entry outside the rule scope.
<!-- SECTION:DESCRIPTION:END -->
