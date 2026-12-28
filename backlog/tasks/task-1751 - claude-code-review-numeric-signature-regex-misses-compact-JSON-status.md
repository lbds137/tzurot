---
id: TASK-1751
title: 'claude-code-review: numeric signature regex misses compact JSON status'
status: Done
assignee: []
created_date: '2026-12-13T20:29:22Z'
updated_date: '2026-12-28T23:22:31Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1717000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried low from PR 2910 Gemini re-review, low 3. The numeric signature regex misses compact JSON such as status:401 with no space after the colon. Fix shape: allow optional whitespace around the colon, or match the number after the colon. Pin with a test case. Area: .github/workflows/claude-code-review.yml. Protected .github file: main-cut PR via visible subagent.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3174 (856ccca9f, sig_matched pinning test).
<!-- SECTION:NOTES:END -->
