---
id: TASK-1735
title: 'Freeze the release train: preflight for main-targeted PRs and workflow-sync'
status: To Do
assignee: []
created_date: '2026-12-10T01:32:15Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1705000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a main-targeted PR (#2898) merged mid-release, so GitHub refused the rebase-merge of release PR 2905 on 12-09 and develop had to be rebased and force-pushed (Deck finding b). Related: TASK-1665 (fast-forward skill rewrite).

What: a Step 3 preflight in tzurot-git-workflow before the bump: no open PRs targeting main, guard:workflow-sync clean. If a main-targeted PR merges mid-release, run release:finalize at once.

Acceptance: the preflight refuses with an open main-targeted PR; the skill names the mid-release finalize step.
<!-- SECTION:DESCRIPTION:END -->
