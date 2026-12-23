---
id: TASK-1891
title: 'Provenance labels: one vocabulary for every consumer'
status: To Do
assignee: []
created_date: '2026-12-23T06:38:30Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1851000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1026: Provenance-header consumers still hand-spell the label vocabulary
  Acceptance: neither `allocationArms.ts` nor `mine-attachment-goldens.ts` contains a hand-spelled provenance label; a test fails if a label added to HEADER_LABELS does not reach the derived matcher; the three deliberately-excluded prose sites above are unchanged.
- [ ] TASK-1397: Two provenance labels sit outside the OUTPUT_CONSTRAINTS vocabulary
  Acceptance: both labels come from the shared table, or are named in the constraint.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
