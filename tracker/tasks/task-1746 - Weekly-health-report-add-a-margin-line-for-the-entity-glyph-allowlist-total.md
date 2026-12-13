---
id: TASK-1746
title: 'Weekly health report: add a margin line for the entity-glyph allowlist total'
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-13T15:22:23Z'
updated_date: '2026-12-13T21:57:13Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1711000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: packages/tooling/src/audits/health-extras.ts reports the raw-content allowlist total in the weekly health report, but the entity-glyph allowlist added in #2912 (entity-glyph-allowlist.ts, entityGlyphBudgetTotal()) has no matching line, so its burn-down is invisible outside the ceiling test.

What: add the sibling bullet for entityGlyphBudgetTotal() beside the raw-content one, with its test.

Acceptance: the weekly report shows the entity-glyph total next to the raw-content total.
<!-- SECTION:DESCRIPTION:END -->
