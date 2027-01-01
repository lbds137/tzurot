---
id: TASK-2034
title: Add extraction goldens for the three new relationship-fact categories
status: To Do
assignee: []
created_date: '2027-01-01T01:40:35Z'
updated_date: '2027-01-01T21:31:13Z'
field_updated_at:
  status: '2027-01-01T20:37:43.077Z'
  assignee: '2027-01-01T20:37:43.077Z'
  labels: '2027-01-01T21:31:13.461Z'
labels:
  - area:ai-worker
  - size:M
  - state:observable
dependencies: []
priority: medium
ordinal: 1991000
workflow_history:
  - at: '2027-01-01T18:57:14Z'
    from: To Do
    status: In Progress
  - at: '2027-01-01T20:37:43Z'
    from: In Progress
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #3206 (TASK-950) widened the extraction prompt's assistant-fact exception to three relationship-fact kinds — a welcomed/reciprocated form of address, an embraced shared reference or running joke, and the assistant's standing disposition toward the user — but `extraction-goldens.json`'s commitment category still covers only the PR-2356 class (promise, standing decision, agreed form of address, advice). No golden exercises the new kinds, so the paid `pnpm eval:extraction` run cannot measure them. Raised by claude-review round 1 on PR #3206; the reviewer OK'd filing it as a follow-up task.

What: add goldens (episodes + expectFacts) covering each new kind — at minimum one welcomed-form-of-address case, one embraced-running-joke case, one standing-disposition case, and one negative case (a name the user rejected or ignored must NOT be extracted); update the corpus `$comment` category description to match. The paid eval run itself stays a manual owner-approved run (model spend), as the corpus `$comment` already states.

Acceptance: the new goldens pass scoring on the next paid `pnpm eval:extraction` run with no fabrication or transient-trap regressions, and the `$comment` describes the widened coverage.

Promote when: the next paid extraction eval run is scheduled, or TASK-907's standing prod review surfaces a welcomed-name example first.

Shipped (PR #3217, merged `4ab374ab0`): 65 goldens including the four new ones, a `relationship` category for the two genuinely new kinds, and the `$comment` update. Review round 1 caught measurement-validity defects (a positive-class promise scored as a violation; goldens copying the prompt's few-shot examples); six goldens reworded before merge. Round-2 review PASS with two low precision findings — a compound expectFacts on `commit-welcomed-address` and a readable standing decision in `commit-rejected-name` — riding a small follow-up PR so the paid run measures clean. Follow-up PR #3219 (merged `96cbb2b39`) shipped those round-2 review-low golden fixes (`commit-welcomed-address`, `commit-rejected-name`, `shared-lyric-with-comment`); follow-ups are tracked in TASK-2044 (cosine dev command + absorb-checking 5 sibling negative goldens), TASK-2042 (split compound shared-text example in `extractionPrompt.ts`), and TASK-2043 (corpus-wide placeholder standardization). Still open: the manual owner-approved `pnpm eval:extraction` run (acceptance clause 1). Parked `state:observable` — observable via that run.
<!-- SECTION:DESCRIPTION:END -->
