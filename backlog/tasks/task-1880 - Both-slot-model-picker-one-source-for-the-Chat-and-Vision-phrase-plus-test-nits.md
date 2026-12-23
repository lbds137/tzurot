---
id: TASK-1880
title: >-
  Both-slot model picker: one source for the Chat and Vision phrase, plus test
  nits
status: To Do
assignee: []
created_date: '2026-12-23T06:34:16Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1840000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1436: Single-source the Chat and Vision both-slot phrase across the Both setters
  Acceptance: one definition; the five sites import it; grep for the inline template returns nothing; bot-client suite green.
- [ ] TASK-1437: PR 2759 round-4 nits: structure-only slot-choices docstring and a both + wasSet:false clear test
  Acceptance: docstring states structure only; new clear test green and reddens if both maps to text.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
