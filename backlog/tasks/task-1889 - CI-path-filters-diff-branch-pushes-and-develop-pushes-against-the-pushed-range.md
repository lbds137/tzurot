---
id: TASK-1889
title: >-
  CI path filters: diff branch pushes and develop pushes against the pushed
  range
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-23T06:37:43Z'
updated_date: '2026-12-28T08:44:17Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1849000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1387: docker-build-smoke paths-filter diffs against main on a branch first push, so every leg builds
  Acceptance: a first push of a branch touching no Dockerfile or build-input config skips every docker leg.
- [ ] TASK-1390: Gate the mutation suite on develop pushes by the pushed range
  Acceptance: a develop push runs the mutation gate with --base github.event.before; a zero or missing base runs the full suite.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
