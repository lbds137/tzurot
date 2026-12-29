---
id: TASK-1094
title: >-
  Codecov component step uploads two JSON files beside lcov.info (disable_search
  unset)
status: Merged
merged_into: TASK-1888
assignee: []
created_date: '2026-09-25 01:23'
updated_date: '2026-12-23T06:37:41Z'
labels:
  - 'area:ci'
  - 'size:S'
  - 'state:ready'
dependencies: []
priority: low
ordinal: 1087000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the `Upload component coverage to Codecov` step in `.github/workflows/ci.yml` names `./coverage/component/lcov.info` but leaves `disable_search` unset, so codecov also picks up `coverage-topology.json` and `test-coverage-baseline.json` and uploads them under the `component` flag (seen in develop CI run 36080696626 while lcov.info itself was missing; the missing-lcov half is fixed by the TASK-614 PR).
Fix shape: set `disable_search: true` on that step (and check the unit-coverage step for the same), then read one CI run to confirm only lcov.info is uploaded under each flag.
Acceptance: the codecov step log lists exactly one file per flag.

Folded into TASK-1888 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1888 tracks it.
<!-- SECTION:DESCRIPTION:END -->
