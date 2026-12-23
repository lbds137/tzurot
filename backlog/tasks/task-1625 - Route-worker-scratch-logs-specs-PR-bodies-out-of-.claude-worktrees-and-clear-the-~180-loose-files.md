---
id: TASK-1625
title: >-
  Route worker scratch (logs, specs, PR bodies) out of .claude/worktrees/ and
  clear the ~180 loose files
status: To Do
assignee: []
created_date: '2026-12-01T23:30:09Z'
updated_date: '2026-12-01T23:31:20Z'
labels:
  - state:ready
  - area:tooling
  - size:S
dependencies: []
priority: low
ordinal: 1610000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Deck 12-01: .claude/worktrees/ holds ~180 loose files (t1534-*.log, task-*-spec.md, pr-body-*.md) beside the agent trees. Route dispatch scratch to a dedicated gitignored dir (e.g. .claude/dispatch/scratch/) in the dispatch tooling/skill, then clear the existing files via deck-trash (list first).
<!-- SECTION:DESCRIPTION:END -->
