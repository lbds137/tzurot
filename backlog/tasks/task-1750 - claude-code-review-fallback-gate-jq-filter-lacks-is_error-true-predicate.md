---
id: TASK-1750
title: 'claude-code-review: fallback gate jq filter lacks is_error == true predicate'
status: To Do
assignee: []
created_date: '2026-12-13T20:28:55Z'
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
