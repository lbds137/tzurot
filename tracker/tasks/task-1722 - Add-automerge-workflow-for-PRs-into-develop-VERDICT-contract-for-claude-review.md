---
id: TASK-1722
title: >-
  Add automerge workflow for PRs into develop (VERDICT contract for
  claude-review)
status: To Do
assignee: []
created_date: '2026-12-09T01:56:17Z'
updated_date: '2026-12-09T02:19:25Z'
labels:
  - area:ci
  - size:M
  - state:ready
  - state:dependent
dependencies: []
priority: medium
ordinal: 1694000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Tzurot has no automerge job. Most sibling repos with a workflows dir already run this job, so develop PRs wait on a hand merge. The owner ruled yes (relayed via a peer session, 2026-12-08): add the automerge, release PRs stay manual.
What: port the automerge and post-merge jobs from seyag .github/workflows/claude-code-review.yml (automerge starts near line 170, per Deck notes; not re-verified here). Tzurot claude-code-review.yml emits no VERDICT line today (grep of .github/workflows finds none), so the review prompt needs the VERDICT: PASS <sha> contract the automerge depends on. Gate the job on base == develop; develop to main release PRs stay manual.
Acceptance: a green develop-targeted PR with a PASS verdict on its head SHA merges through the workflow with no hand merge; a release PR into main never auto-merges; a FAIL or missing verdict leaves the PR open. Prove both branches in dev before relying on it.
<!-- SECTION:DESCRIPTION:END -->
