---
id: TASK-1928
title: Load the whole denylist, in a fixed order
status: Done
assignee: []
created_date: '2026-12-24T01:32:49Z'
updated_date: '2026-12-24T19:19:43Z'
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

Shipped in PR 3084. Declined from its review: reading all pages in one RepeatableRead transaction, because the bot replays add and remove events that arrive during a load.
<!-- SECTION:DESCRIPTION:END -->
