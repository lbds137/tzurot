---
id: TASK-1720
title: Standard progress surface for long-running jobs (export, import)
status: To Do
assignee: []
created_date: '2026-12-09T01:10:27Z'
updated_date: '2026-12-23T06:21:21Z'
labels:
  - area:bot-client
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1692000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner (relayed by DP, 2026-12-08): there is no good or standardized way to keep track of export progress. backlog/active-epic.md already attaches long-running job progress feedback (account export, shapes import/export) to the UX epic as design-first; this task promotes it to its own unit.
What: design one progress surface every long-running job uses (status message lifecycle, percent or stage reporting from the job, completion and failure delivery, where the user checks status later), then adopt it across the existing import/export jobs. Design first; the import/export UX audit task feeds it.
Acceptance: an accepted design, and every import/export job reports progress through it.
Related: TASK-7, TASK-133, TASK-273, TASK-282, doc-5.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Scope change 2026-12-23: shapes.inc import and export are being removed (TASK-1870), so the shapes part of this card is dropped. The rest stands.
<!-- SECTION:NOTES:END -->
