---
id: TASK-1875
title: >-
  Release docs: sweep the four stale spots in the release tooling and
  git-workflow skill
status: To Do
assignee: []
created_date: '2026-12-23T06:32:21Z'
labels:
  - area:skills
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1835000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: four small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-15: release:finalize prerelease-sweep follow-ups (doc sync)
  Acceptance: the finalize JSDoc, the git-workflow skill step 6 and OPS_CLI_REFERENCE.md all mention the prerelease sweep.
- [ ] TASK-911: release:range should note the gh pr diff 20k-line cap on large release PRs
  Acceptance: release:range prints a line count and a cap warning when it exceeds 20,000; the skill names the local fallback.
- [ ] TASK-1034: git-workflow skill: main-cut recipe must unset upstream and declare GITHUB_BASE_REF=main before the first push
  Acceptance: the recipe names GITHUB_BASE_REF=main for the first push and the unset-upstream step; a dry read of the recipe by a fresh session produces a first push that passes the pre-push guard.
- [ ] TASK-1190: tzurot-git-workflow still names session-per-release as the owners preferred cadence
  Acceptance: the skill states the weekly cadence, no remaining per-release claim; a skills PR carries it (skills are review-gated, not direct develop commits).

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
