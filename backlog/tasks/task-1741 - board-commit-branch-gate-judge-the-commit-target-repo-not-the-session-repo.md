---
id: TASK-1741
title: 'board-commit-branch-gate: judge the commit target repo, not the session repo'
status: To Do
assignee: []
created_date: '2026-12-10T17:15:56Z'
labels:
  - area:hooks
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1709000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the board-commit-branch-gate PreToolUse hook pattern-matches board paths and judges the branch of the session project dir, so committing a board file in ANOTHER checkout (deck-platform TASK-666 note, 12-10) from a tzurot session blocked twice - two wasted cycles, and the documented TZUROT_ALLOW_BOARD_ON_FEATURE escape fired once for a commit that was never on a tzurot feature branch.
What: resolve the repo the commit actually targets (git -C dir, or the cwd a leading cd produced) and judge THAT repo branch; keep blocking genuine tzurot feature-branch board commits unchanged.
Acceptance: a git -C other-repo board-path commit on its main/develop no longer blocks; a tzurot feature-branch board commit still blocks; guard:hook-probes green after the edit.
<!-- SECTION:DESCRIPTION:END -->
