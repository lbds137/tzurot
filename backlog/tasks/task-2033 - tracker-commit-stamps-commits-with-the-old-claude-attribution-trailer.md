---
id: TASK-2033
title: tracker:commit stamps commits with the old Claude attribution trailer
status: In Progress
assignee:
  - Tzurot
created_date: '2027-01-01T00:04:54Z'
updated_date: '2027-01-01T06:19:35Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1990000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: `pnpm ops tracker:commit` generates its commit message from a template that ends `Co-Authored-By: Claude <noreply@anthropic.com>`, so board commits pushed through it carry the stale attribution line (observed on 21d437b57 and 229f32201, 2026-12-31/2027-01-01). Hand commits use the current generated-with line plus the driver's own trailer.

What: update the template in the tracker:commit generator (packages/tooling) to the current attribution line the session actually ran under — or drop the trailer from the template and let the committing session supply it.

Acceptance: a board commit through tracker:commit carries the current attribution trailer.

Promote when: next board commit via tracker:commit, or the next tooling-DRY pass.
<!-- SECTION:DESCRIPTION:END -->
