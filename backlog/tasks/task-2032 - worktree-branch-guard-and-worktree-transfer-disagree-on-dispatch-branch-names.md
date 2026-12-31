---
id: TASK-2032
title: >-
  worktree-branch-guard and worktree:transfer disagree on dispatch-branch
  names
status: To Do
assignee: []
created_date: '2026-12-31T23:44:44Z'
updated_date: '2026-12-31T23:44:44Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1989000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a manual dispatch worktree created as `wt/task-950` gets renamed by the worktree-branch-guard hook to `worktree-wt/task-950`, but `pnpm ops worktree:transfer` refuses any branch not matching `worktree-agent-*` (its sanctioned-removal check). The driver renamed the branch by hand before transfer; a fresh session hits the same refusal.

What: pick one shape — either the guard keeps `wt/*` names and transfer widens its accepted pattern to `worktree-wt/*`, or the guard passes dispatch-shaped names through unchanged, or transfer accepts any locally-created dispatch branch it can prove is clean. Evidence: seyag `worktree-branch-guard` hook (renamed at creation 2026-12-31) vs packages/tooling `worktree:transfer` refusal (`worktree-registered`).

Acceptance: creating a dispatch worktree and transferring it needs no manual rename.

Promote when: next manual worktree dispatch, or a deck-platform-side fix to the guard.

Recommendation: widen transfer to accept `worktree-wt/*` — the guard rename is the newer, deliberate behavior; the `worktree-agent-*` check in transfer predates it.
<!-- SECTION:DESCRIPTION:END -->
