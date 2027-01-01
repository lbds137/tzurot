---
id: TASK-2034
title: Add extraction goldens for the three new relationship-fact categories
status: In Progress
assignee:
  - tzurot
created_date: '2027-01-01T01:40:35Z'
updated_date: '2027-01-01T18:57:14Z'
field_updated_at:
  status: '2027-01-01T18:57:14.099Z'
  assignee: '2027-01-01T18:57:14.099Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1991000
workflow_history:
  - at: '2027-01-01T18:57:14Z'
    from: To Do
    status: In Progress
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #3206 (TASK-950) widened the extraction prompt's assistant-fact exception to three relationship-fact kinds — a welcomed/reciprocated form of address, an embraced shared reference or running joke, and the assistant's standing disposition toward the user — but `extraction-goldens.json`'s commitment category still covers only the PR-2356 class (promise, standing decision, agreed form of address, advice). No golden exercises the new kinds, so the paid `pnpm eval:extraction` run cannot measure them. Raised by claude-review round 1 on PR #3206; the reviewer OK'd filing it as a follow-up task.

What: add goldens (episodes + expectFacts) covering each new kind — at minimum one welcomed-form-of-address case, one embraced-running-joke case, one standing-disposition case, and one negative case (a name the user rejected or ignored must NOT be extracted); update the corpus `$comment` category description to match. The paid eval run itself stays a manual owner-approved run (model spend), as the corpus `$comment` already states.

Acceptance: the new goldens pass scoring on the next paid `pnpm eval:extraction` run with no fabrication or transient-trap regressions, and the `$comment` describes the widened coverage.

Promote when: the next paid extraction eval run is scheduled, or TASK-907's standing prod review surfaces a welcomed-name example first.
<!-- SECTION:DESCRIPTION:END -->
