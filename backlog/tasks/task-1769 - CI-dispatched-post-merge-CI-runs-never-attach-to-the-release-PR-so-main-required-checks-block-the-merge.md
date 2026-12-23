---
id: TASK-1769
title: >-
  CI: dispatched post-merge CI runs never attach to the release PR, so main
  required checks block the merge
status: Done
assignee: []
created_date: '2026-12-14T15:14:06Z'
updated_date: '2026-12-14T20:00:14Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1733000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: release PR 2944 (beta.259), 2026-12-14. Head 6eb4fb45c was a bot-automerged develop commit (version-bump PR 2942), so its only ci.yml run was the post-merge workflow_dispatch run from TASK-1755 (run 49316895277, all jobs success). gh pr merge 2944 --rebase failed with "the base branch policy prohibits the merge"; mergeStateStatus BLOCKED. The GraphQL statusCheckRollup for the PR head listed only assign, claude-review, CodeQL, GitGuardian, codecov and automerge/post-merge. None of the dispatch run checks (lint, build, unit-tests, etc.) were attached, and none counted as required, though the commit check-runs API shows them success at that SHA. Main ruleset 5788828 requires those contexts. Unblocked by pushing a board-only commit to develop (push-event run).

What: make the release head always carry a push-event (or PR-attached) run of the required jobs. Candidates: have the post-merge job push nothing but instead let release PR creation dispatch a push-equivalent; run ci.yml on pull_request for base main only; or make release:develop-ci (or a release:open step) detect a dispatch-only tip and say to push a board commit. Verify which events GitHub attaches to a PR rollup before choosing (not verified beyond this one observation).

Acceptance: a release PR whose develop tip is a bot merge becomes mergeable without a hand-made board push, or the release tooling detects the state and names the step.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
carried from #2945 (review lows, ride the next process-work PR): (1) comments/PR body call every pull_request into main a release PR with head develop; main-cut PRs into main take this path too (`.github/workflows/ci.yml` fixup-check + mutation-gate comments); (2) each develop advance during an open release PR now costs a dispatch run plus a full pull_request run (synchronize); consider `types`; (4) the two `github.base_ref != 'main'` conditions are unpinned in `workflow-job-contexts.test.ts`; (5) `main-required-checks.ts:35` JSDoc line ~125 cols, rewrap. Runtime proof still owed: beta.260 release PR must show the 13 required contexts in its rollup.

Fix shipped in cf46202d2 (#2945). Runtime proof outstanding: a PR into main must show main's 13 required contexts in its statusCheckRollup. Planned proof: the beta.260 release PR (or an earlier draft probe PR into main, if the owner approves).

Runtime proof 2026-12-14: draft probe PR 2946 (develop to main, closed unmerged) carried all 13 required contexts SUCCESS at 6dc763adb, mergeStateStatus CLEAN.
<!-- SECTION:NOTES:END -->
