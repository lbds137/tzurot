---
id: TASK-1893
title: >-
  Orchestration skill: inner workers never run heavy gates, and specs name the
  structure gate
status: To Do
assignee: []
created_date: '2026-12-23T06:39:02Z'
labels:
  - area:skills
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1853000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1139: Nested dispatch contract: the inner worker never runs a heavy gate while the orchestrator does
  Acceptance: the contract bullet exists; the next nested dispatch prompt carries it.
- [ ] TASK-1150: Orchestration spec template: name the repo-level structure/colocation gate for units creating new files
  Acceptance: the line exists in the skill; the next new-file unit names the structure gate in its spec.
- [ ] Spec template: name the repo-wide generated surfaces a dispatched worker's scoped floor cannot see. Members, each missed once: api-gateway route-count sum + generated clients, clients topology map, command-manifest snapshot, conformance fixtures, CPD ratchet, duplicate-exports, surface-inventory pair (all on TASK-312), and the component-tier schema-completeness tests — the account-deletion residue classification in `AccountDeletionService.component.test.ts` reddened TASK-389 PR-1's cloud run r1 after local floors were green.
  Acceptance: the spec template's files-in-scope/verification guidance lists the members or points at them; the next dispatch spec touching one of these surfaces names it.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
