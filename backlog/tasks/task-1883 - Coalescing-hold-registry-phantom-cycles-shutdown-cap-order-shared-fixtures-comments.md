---
id: TASK-1883
title: >-
  Coalescing-hold registry: phantom cycles, shutdown, cap order, shared
  fixtures, comments
status: To Do
assignee: []
created_date: '2026-12-23T06:35:46Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1843000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: five small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Extract the shared fixtures (TASK-1635) first; the other tests then use them.

What:

- [ ] TASK-1461: Tear down the phantom hold cycle when a refused fan-out never consumes its handoff
  Acceptance: a refused fan-out tears down or promotes; the updated test pins the new outcome.
- [ ] TASK-1462: Stop hold-cycle creation and job submission during shutdown; unref deadline timers
  Acceptance: a trigger arriving during shutdown neither submits nor arms a live timer; timers unref their handles.
- [ ] TASK-1463: Make the skipped-list cap trim by createdTimestamp in both cap paths
  Acceptance: both cap paths drop oldest by createdTimestamp; out-of-order cap test green.
- [ ] TASK-1464: Sweep doc-66 hold-registry headers and comments to the shipped behavior
  Acceptance: header and comments describe the shipped behavior.
- [ ] TASK-1635: Extract shared coalescing-hold test fixtures module
  Acceptance: both test files consume the shared module, all three suites green, cpd:filtered shows no new pair.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
