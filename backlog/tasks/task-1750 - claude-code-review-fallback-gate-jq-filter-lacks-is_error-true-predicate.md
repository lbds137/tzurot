---
id: TASK-1750
title: 'claude-code-review: fallback gate jq filter lacks is_error == true predicate'
status: Done
assignee: []
created_date: '2026-12-13T20:28:55Z'
updated_date: '2026-12-28T22:39:15Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1716000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried low from PR 2910 Gemini re-review, low 2. The jq filter for the z.ai fallback gate does not check .is_error == true. Fix shape: add the explicit predicate. Area: .github/workflows/claude-code-review.yml. Protected .github file: main-cut PR via visible subagent.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3173 (39250338f on main, synced to develop).
<!-- SECTION:NOTES:END -->
