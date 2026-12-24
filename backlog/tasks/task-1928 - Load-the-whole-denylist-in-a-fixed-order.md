---
id: TASK-1928
title: Load the whole denylist, in a fixed order
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T01:32:49Z'
updated_date: '2026-12-24T18:40:04Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1887000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the cache load in services/api-gateway/src/routes/admin/denylist.ts reads at most 10,000 rows with no order and logs a warning past that. Today the list is far smaller. Neighbour: TASK-1154 (retry of the same load).

What: read the rows in pages until the end, ordered by id.

Acceptance: a test with more rows than one page loads all of them.
<!-- SECTION:DESCRIPTION:END -->
