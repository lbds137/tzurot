---
id: TASK-1896
title: 'Model capability cache: keep model and model:free apart, and one case rule'
status: To Do
assignee: []
created_date: '2026-12-23T06:39:51Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1856000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-569: model vs model:free context-length conflation now persists 24h via the memo
  Acceptance: an exact-id match is preferred over the :free variant; if no divergent pair exists in the catalog, the finding is recorded here and the item closed.
- [ ] TASK-1531: Make the ModelCapabilityChecker free-suffix strip and capability cache case-consistent
  Acceptance: tests pin a :FREE id resolving and two casings sharing one capability-cache entry.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
