---
id: TASK-1616
title: 'knip config hint: redundant tooling entry pattern src/resource/exec.ts'
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-11-30T07:50:00Z'
updated_date: '2026-12-02T17:07:57Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1603000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: pnpm knip prints a configuration hint, Remove redundant pattern from knip.json -> packages/tooling -> entry (src/resource/exec.ts!). Not a gate failure, but stale config noise in every quality run (seen on the TASK-1550 PR run).

What: confirm the pattern is covered by another entry, then drop it from knip.json.

Acceptance: knip runs with no configuration hints.
<!-- SECTION:DESCRIPTION:END -->
