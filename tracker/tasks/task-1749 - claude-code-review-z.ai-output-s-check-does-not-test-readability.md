---
id: TASK-1749
title: 'claude-code-review: z.ai output -s check does not test readability'
status: To Do
assignee: []
created_date: '2026-12-13T20:28:22Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1715000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried low from PR 2910 Gemini re-review (VERDICT PASS on 6b1f00ec5), low 1. The -s check on the z.ai output file does not test readability, so a non-empty unreadable file reports a misleading message. Fix shape: add a readable (-r) test in the same branch. Area: .github/workflows/claude-code-review.yml. Protected .github file: lands via a main-cut PR through a visible subagent.
<!-- SECTION:DESCRIPTION:END -->
