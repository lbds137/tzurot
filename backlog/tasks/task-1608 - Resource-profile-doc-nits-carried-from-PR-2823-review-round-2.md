---
id: TASK-1608
title: Resource-profile doc nits carried from PR 2823 review round 2
status: To Do
assignee: []
created_date: '2026-11-29T18:54:00Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1598000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried from #2823 (review round 2), expired at its pickup (the TASK-201 weekly-audit PR, a different area).

What: (a) 05-tooling.md per-package fallback loop: export the 3072 heap cap there, or point it at VITEST_MAX_WORKERS=1 pnpm test:low-mem; (b) docs/reference/tooling/resource-profiles.md: scope the RSS conclusion to what was measured and state the doubled ceiling; (c) make the test:low-mem line agree with the Deck default profile line.

Acceptance: all three edits land in one docs/rules PR; lines:check green.
<!-- SECTION:DESCRIPTION:END -->
