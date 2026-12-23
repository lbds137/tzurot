---
id: TASK-1874
title: >-
  characters:import: match the Discord import slug rule and pin the mirrored
  facts
status: To Do
assignee: []
created_date: '2026-12-23T06:32:00Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1834000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1128: characters:import --as-user for a non-owner skips the -username slug suffix the Discord import applies
  Acceptance: a non-owner --as-user run either produces the same slug the Discord command would, or refuses up front. Owner-only use (the default) is unaffected today.
- [ ] TASK-1129: characters:import mirrors two cross-package facts without a pin: the list-route caps and the UserService username guard
  Acceptance: changing a list.ts take cap, or the UserService username-upgrade condition, turns a tooling test red.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
