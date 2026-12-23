---
id: TASK-1719
title: UX audit of every import and export entry point
status: To Do
assignee: []
created_date: '2026-12-09T01:10:03Z'
updated_date: '2026-12-23T06:21:15Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1691000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner (relayed by DP, 2026-12-08): the UX around the various imports and exports the bot supports is likely inconsistent and in need of improvement.
What: inventory every import/export entry point (account export, shapes import/export, character/persona import, memory archive, any others), and for each record the command shape, acknowledgement, progress feedback, completion and failure messaging, and delivery channel. Compare against the UX design-system spec (docs/proposals/backlog/ux-design-system-spec.md) and list the inconsistencies.
Acceptance: a findings table per entry point plus a ranked fix list, filed as members of the standard-progress-surface task where they overlap.
Related: TASK-7, TASK-133, TASK-273, TASK-282, doc-5; backlog/active-epic.md (long-running job progress feedback, design first).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Scope change 2026-12-23: shapes.inc import and export are being removed (TASK-1870), so the shapes part of this card is dropped. The rest stands.
<!-- SECTION:NOTES:END -->
