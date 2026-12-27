---
id: TASK-1979
title: 'Request logs: mask one-time path segments the way query values are masked'
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-27T16:43:11Z'
updated_date: '2026-12-27T17:50:09Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1937000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the request logger redacts sensitive query values but leaves path segments as they are.

What: extend sanitizeRequestObject in logSanitizer.ts.

Acceptance: a requestLogger test on such a path. Rides with the first memory privacy fix.
<!-- SECTION:DESCRIPTION:END -->
