---
id: TASK-1886
title: >-
  Provenance header tests: hand-table invariants, astral row and the three-cases
  pointer
status: To Do
assignee: []
created_date: '2026-12-23T06:36:44Z'
labels:
  - area:common-types
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1846000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: three small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1490: attachmentProvenance tests: astral Cf row and an invariant-only real-timers comment
  Acceptance: the astral row passes on the fixed regex; the comment carries no present-state claim.
- [ ] TASK-1634: Un-ambiguate the three-cases pointer in neutralizeHeaderMarkers JSDoc
  Acceptance: the pointer matches exactly three cases.
- [ ] TASK-1649: Provenance hand-table invariants: pin NFKC capital coverage, class disjointness, keep tie throws in-collection acceptable
  Acceptance: (a) mutating a swept capital to fold to a letter heading no label reddens the count assertion; (b) temporarily inserting a whitespace or Mn codepoint into a hand table reddens the disjointness test; both restored green; full file suite green; no src changes.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
