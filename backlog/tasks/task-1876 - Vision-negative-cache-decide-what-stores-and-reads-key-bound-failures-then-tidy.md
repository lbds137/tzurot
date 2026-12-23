---
id: TASK-1876
title: >-
  Vision negative cache: decide what stores and reads key-bound failures, then
  tidy
status: To Do
assignee: []
created_date: '2026-12-23T06:32:36Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1836000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: three small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Decide TASK-1434 first: if key-bound entries are dead writes, TASK-9 may have nothing left to do.

What:

- [ ] TASK-9: Vision single-flight loser: re-check negative cache after fall-through
  Acceptance: a waiter that falls through re-checks the negative cache before calling the provider, with a test.
- [ ] TASK-874: Three structurally identical vision cache-key option types should share one exported definition
  Acceptance: one exported type, the two local duplicates deleted, ai-worker typecheck and test suites green.
- [ ] TASK-1434: Vision negative cache stores key-bound failures that no live path reads; describeImage skipNegativeCache=false default is test-only
  Acceptance: no write without a reader; describeImage has no mode only tests reach (or a comment names its intended caller); ai-worker suite green.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
