---
id: TASK-1629
title: Widen lossy-pipe-guard class to non-git state-changing commands
status: To Do
assignee: []
created_date: '2026-12-02T17:10:36Z'
updated_date: '2026-12-02T17:18:37Z'
labels:
  - area:seyag
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1614000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: on 11-30 a piped state-changing non-git command hid its own error: claude-role --set printed "unknown argument" + usage to stderr, and 2>&1 | tail -1 kept only the usage last line, which was misread as a refusal — the stamp fell back to a hand edit and a bogus task premise survived 2 days (TASK-1620, now obsolete). lossy-pipe-guard covers git commit/push, gh reads and vitest, not arbitrary state-changing tool commands.

What: in the seyag plugin (public — generic mechanism, no Deck names), widen the guard class or document the pattern: output-filtering (tail/head/grep) a command whose stdout/stderr may carry an error from a state-changing tool (claude-role --set, pnpm ops mutations) belongs in the same blocked shape as piped git commit. Scope carefully: reads stay legal, only known write-verbs + filter pipes block.

Acceptance: the 11-30 shape (claude-role --set ... | tail) is blocked or warned by the guard; existing allowed shapes stay allowed.
<!-- SECTION:DESCRIPTION:END -->
