---
id: TASK-1892
title: >-
  removed-identifier-sweep hook: precision, cap recall and the out-of-repo
  fallback probe
status: To Do
assignee: []
created_date: '2026-12-23T06:38:44Z'
labels:
  - area:hooks
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1852000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1272: removed-identifier-sweep precision: cap recall vs local consts, .md prose extraction, probe/doc riders
  Acceptance: a probe case with 41 local consts and 1 exported reports the export; the riders in the old card are done or declined with a reason.
- [ ] TASK-1276: Port the out-of-repo fallback pin to removed-identifier-sweep.probe.sh
  Acceptance: the fallback arm is pinned in removed-identifier-sweep.probe.sh, or removed from both hooks.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
