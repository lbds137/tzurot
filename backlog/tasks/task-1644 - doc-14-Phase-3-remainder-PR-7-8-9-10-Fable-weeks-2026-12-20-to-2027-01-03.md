---
id: TASK-1644
title: doc-14 Phase 3 remainder PR-7/8/9-10 - Fable weeks 2026-12-20 to 2027-01-03
status: To Do
assignee: []
created_date: '2026-12-03T22:33:11Z'
updated_date: '2026-12-23T06:21:26Z'
labels:
  - area:bot-client
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1624000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner slotted the reopened doc-14 sweep waves into 2026-12-20 to 2027-01-03, the two Fable weeks, using the two banked Fable resets (deck-platform lanes/anthropic-resets.toml [fable]; no other work booked there). Fable on design and review.

What: the Phase 3 remainder, per the approved 2026-07-20 plan:
- PR-7: /deny redesign (doc-87 direction 2, decided 2026-09-02: /deny user {scope} + /deny server, mirrored by /undeny; D13 modal form, autocomplete, display/terminal-render fixes).
- PR-8: picker hygiene (D11: /admin perms zero-string, 3 bespoke autocompletes onto the shared formatter, placeholders).
- PR-9/10: factory migration sweep + router adoption (10 families). The raw-split ESLint ban shipped early under TASK-1643 (#2914, `@tzurot/no-raw-custom-id-split`), so PR-9/10 keeps only the sweep: migrate the 14 grandfathered sites and shrink `packages/tooling/src/eslint/custom-id-split-allowlist.ts` to empty as each one moves onto defineCustomIdFamily.
Grounded correction 2026-12-03: PR-6a/6b SHIPPED (#2520/#2526, 2026-09-24) - the queue text saying "PR-6a onward" is stale; this starts at PR-7.
Attached design items ride when their wave opens: long-running job progress feedback (account export, shapes import/export - design first) and shapes slash subcommands landing on the browse detail view.

Promote when: the 2026-12-20 window opens; production issues preempt. If doc-11 stability work still holds the lanes at window open, the owner decides the swap. Related: doc-14, TASK-1643 (enforcement, B lane, now).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Scope change 2026-12-23: shapes.inc import and export are being removed (TASK-1870), so the shapes part of this card is dropped. The rest stands.
<!-- SECTION:NOTES:END -->
