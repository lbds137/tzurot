---
id: TASK-1752
title: >-
  claude-code-review: sig_matched auth capture hides failing substitution;
  verify placeholder key shadowing
status: To Do
assignee: []
created_date: '2026-12-13T20:29:56Z'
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
