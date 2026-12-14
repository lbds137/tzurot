---
id: TASK-1761
title: >-
  Tooling real-logic coverage gaps outside the TASK-51 list:
  db/create-safe-migration.ts and lint/complexity-report.ts
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-14T04:33:45Z'
updated_date: '2026-12-14T06:06:18Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1726000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Codecov develop 117e6021a: packages/tooling/src/db/create-safe-migration.ts 16% (154 missed lines) and lint/complexity-report.ts 58% (51 missed). Neither is a wrapper path, and neither was on the June TASK-51 list, so TASK-51 does not cover them.
What: error-path and branch tests in each colocated test file.
Acceptance: each file at 80%+ lines; every new test reddens under a named mutation.
<!-- SECTION:DESCRIPTION:END -->
