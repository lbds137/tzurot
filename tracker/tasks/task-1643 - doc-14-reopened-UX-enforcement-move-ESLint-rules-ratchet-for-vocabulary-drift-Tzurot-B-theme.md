---
id: TASK-1643
title: >-
  doc-14 reopened - UX enforcement move (ESLint rules + ratchet for vocabulary
  drift) - Tzurot B theme
status: To Do
assignee: []
created_date: '2026-12-03T22:32:19Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1623000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner reopened doc-14 on 2026-12-03 (verbatim: "it is kind of a thorn in my side and I keep seeing little inconsistencies in random places"); her slotting call via AUQ: run it ALONGSIDE stability, enforcement first. This is the enforcement half, slotted NOW as the Tzurot B lane theme next to the doc-11 stability epic (agentic scaffolding keeps the main slot).

What: extend UX enforcement so new drift is structurally blocked - ESLint rules plus a literal-adoption ratchet per platform-portable-ux-design.md section 1 move 3 and section 4.5. FIRST check what is already enforced, so nothing is duplicated:
- ops commands:audit (already in CI) covers the command-grammar slice: category coverage, command/subcommand descriptions, subcommand naming, option-name drift, component-handler completeness (packages/tooling/src/dev/commandsAuditChecks.ts).
- ESLint no-raw-content-literals AST rule + shrinking allowlist (PR-3/#1745); ModalBuilder ban + danger-button-order rule (PR-0/#1740); selector-description live-tree invariant test (PR-5/#1748).
Uncovered candidates from section 4.5 + G10: vocabulary-registry adoption (entity emojis, badges, legends - the inconsistency class the owner keeps seeing), raw customId split ban (currently a PR-9/10 rider; may pull forward), list-grammar and timestamp conventions.

Assignee: Tzurot B claims with -a. Related: doc-14, TASK-1643 (the Fable-weeks sweep waves).
<!-- SECTION:DESCRIPTION:END -->
