---
id: TASK-1752
title: >-
  claude-code-review: sig_matched auth capture hides failing substitution;
  verify placeholder key shadowing
status: Done
assignee: []
created_date: '2026-12-13T20:29:56Z'
updated_date: '2026-12-28T22:40:24Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1718000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried low from PR 2910 Gemini re-review, low 4. In sig_matched, if auth=$(...) runs under errexit semantics that can hide a failing command substitution. Fix shape: capture the exit status explicitly. Also unverified: whether the action internal handling can shadow the placeholder ANTHROPIC_API_KEY; verify on the first real z.ai fallback run. Area: .github/workflows/claude-code-review.yml. Protected .github file: main-cut PR via visible subagent.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
sig_matched exit-status capture shipped in PR #3173 (39250338f on main, synced to develop); live ANTHROPIC_API_KEY non-shadowing check moved to Deferred TASK-2017.
<!-- SECTION:NOTES:END -->
