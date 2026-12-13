---
id: TASK-1722
title: >-
  Add automerge workflow for PRs into develop (VERDICT contract for
  claude-review)
status: Done
assignee: []
created_date: '2026-12-09T01:56:17Z'
updated_date: '2026-12-13T23:16:58Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1694000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Tzurot has no automerge job. Most sibling repos with a workflows dir already run this job, so develop PRs wait on a hand merge. The owner ruled yes (relayed via a peer session, 2026-12-08): add the automerge, release PRs stay manual.
What: port the automerge and post-merge jobs from seyag .github/workflows/claude-code-review.yml (automerge starts near line 170, per Deck notes; not re-verified here). Tzurot claude-code-review.yml emits no VERDICT line today (grep of .github/workflows finds none), so the review prompt needs the VERDICT: PASS <sha> contract the automerge depends on. Gate the job on base == develop; develop to main release PRs stay manual.
Acceptance: a green develop-targeted PR with a PASS verdict on its head SHA merges through the workflow with no hand merge; a release PR into main never auto-merges; a FAIL or missing verdict leaves the PR open. Prove both branches in dev before relying on it.
Blocked on: DP TASK-666 (cloud-launch/cloud-test per-run `--env KEY=VALUE`, allowlisted, starting with GITHUB_BASE_REF). Cloud run task-1722-automerge-991991b3b1-20261209T020113Z went red at the quality tier: guard:workflow-sync cannot read the PR base in a cloud session (GraphQL 403), so the main-cut PR's workflow-sync check needs GITHUB_BASE_REF=main for that run. When TASK-666 ships, re-run 991991b3b1 with `--env GITHUB_BASE_REF=main`, then the merge conditions. Branch worktree-agent-task-1722-automerge kept as is.
<!-- SECTION:DESCRIPTION:END -->

carried from #2908: live-canary clause of the acceptance ("Prove both branches in dev") — first real develop-targeted PR after 12-10 goes through the verdict-gated automerge workflow; verify it merges itself on a PASS verdict and that a release PR into main does NOT.

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped via #2908/#2909 (automerge job on main at claude-code-review.yml:431). Verified 12-13: develop PRs #2919-2921 merged by app/github-actions; release PR #2918 merged by hand. Follow-up gap filed as TASK-1755.
<!-- SECTION:NOTES:END -->
