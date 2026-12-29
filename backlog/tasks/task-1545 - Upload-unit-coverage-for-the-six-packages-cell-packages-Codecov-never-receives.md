---
id: TASK-1545
title: Upload unit coverage for the six packages-cell packages Codecov never receives
status: Merged
merged_into: TASK-1888
assignee: []
created_date: '2026-11-25T15:43:00Z'
updated_date: '2026-12-23T06:37:41Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1543000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the unit-tests packages cell (.github/workflows/ci.yml, matrix cell: packages) runs test:coverage for cache-invalidation, clients, config-resolver, conversation-history, embeddings and identity, each of which writes coverage/lcov.info, but the cell uploads only packages/common-types/coverage/lcov.info. Their unit coverage never reaches Codecov; only the component flag covers packages/, so a regression in a unit-tested branch there is invisible to the patch gate. Found while doing TASK-1535, which gave test-utils its own upload and flag.

What: one upload per package, each under its own flag with paths in codecov.yml (Codecov flags docs warn that one upload carrying several flags applies the whole report to every flag). Measure the project-coverage effect first: all: true adds every src file, so a package with untested files can lower the project percentage (threshold 2 percent).

Design input (PR 2811 review, finding 3): TASK-1535's step hardcodes one path and one flag, and six more copies would be near-identical. Decide before building: drive the uploads from a matrix list field (one codecov CLI invocation per package in a script step), or keep per-step copies adjacent. Upload-step if: conditions should match the existing cell upload either way.

Acceptance: Codecov shows each of the six flags from its own unit run, and the project status stays green.

Folded into TASK-1888 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1888 tracks it.
<!-- SECTION:DESCRIPTION:END -->
