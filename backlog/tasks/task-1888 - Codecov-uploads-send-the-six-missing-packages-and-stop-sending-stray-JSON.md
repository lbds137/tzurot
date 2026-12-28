---
id: TASK-1888
title: 'Codecov uploads: send the six missing packages and stop sending stray JSON'
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-23T06:37:21Z'
updated_date: '2026-12-28T08:44:14Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1848000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1094: Codecov component step uploads two JSON files beside lcov.info (disable_search unset)
  Acceptance: the codecov step log lists exactly one file per flag.
- [ ] TASK-1545: Upload unit coverage for the six packages-cell packages Codecov never receives
  Acceptance: Codecov shows each of the six flags from its own unit run, and the project status stays green.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
