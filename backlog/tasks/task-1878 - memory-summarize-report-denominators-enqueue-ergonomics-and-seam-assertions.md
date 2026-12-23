---
id: TASK-1878
title: 'memory:summarize: report denominators, enqueue ergonomics and seam assertions'
status: To Do
assignee: []
created_date: '2026-12-23T06:33:21Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1838000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: three small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-910: memory:summarize ergonomics: addBulk enqueue and a --limit truncation notice
  Acceptance: a 5000-row dry run is not the bottleneck against the model queue; the truncation line appears in the report when and only when the cap binds.
- [ ] TASK-1351: Summarize report diagnosability residue - denominator note and cross-service JSDoc pointer
  Acceptance: the report prints the breakdown total, or a note that the breakdown covers the window only; the JSDoc names writeArchiveSummaryFailure.
- [ ] TASK-1352: Summarize round-8 review residue - seam assertion on the new query and dead re-admission wording
  Acceptance: seam assertions cover FAILED_BY_ERROR_CLASS_SQL and its DEAD twin; the re-admission wording matches the code.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
