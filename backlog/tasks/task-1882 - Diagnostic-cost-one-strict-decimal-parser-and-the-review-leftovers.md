---
id: TASK-1882
title: 'Diagnostic cost: one strict-decimal parser and the review leftovers'
status: To Do
assignee: []
created_date: '2026-12-23T06:35:21Z'
labels:
  - area:common-types
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1842000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: TASK-1448 lists 7 items; go through each in the old card.

What:

- [ ] TASK-1447: Consolidate the strict-decimal parsers (api-gateway parseFiniteNumber, bot-client STRICT_DECIMAL_RE)
  Acceptance: one regex source; both call sites keep their current accepted sets (exponent rejected in bot-client, accepted in api-gateway), pinned by tests.
- [ ] TASK-1448: diagnosticCost residue from the PR 2762 final reviews (log wording, test overlap, -1 tier overlay)
  Acceptance: each item fixed or ruled out with its reason.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
