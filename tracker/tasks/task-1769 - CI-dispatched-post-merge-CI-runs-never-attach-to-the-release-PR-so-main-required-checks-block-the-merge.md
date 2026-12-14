---
id: TASK-1769
title: >-
  CI: dispatched post-merge CI runs never attach to the release PR, so main
  required checks block the merge
status: To Do
assignee: []
created_date: '2026-12-14T15:14:06Z'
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
