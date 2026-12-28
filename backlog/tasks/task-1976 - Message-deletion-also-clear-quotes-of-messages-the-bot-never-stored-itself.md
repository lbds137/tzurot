---
id: TASK-1976
title: 'Message deletion: also clear quotes of messages the bot never stored itself'
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T16:37:57Z'
updated_date: '2026-12-28T03:03:02Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1934000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deleting a message already clears stored copies of it. The same should hold when only a quote of it was stored.

What: applyLiveDeletes, the ids with no matching history row.

Acceptance: a component test deletes a message that exists only as a quote and finds no copy left.

Design (from a read of the code and a measurement, 2026-12-27):
- Reuse, nothing new to build: for the unmatched ids, one transaction runs `findRowsQuoting`, `lockHistoryRows` on the hits, reads each hit's quote snapshot with `extractQuotedReferences`, then `removeStoredQuotes`. After the commit, `cutQuotesFromMemories` cuts the memories and waiting rows. It already matches on the stored snapshot alone, so the missing history text is not a problem.
- Same steps as `commitDeletion` in `forgetDeletedMessages.ts`: share the quoting-row read instead of copying it.
- Search start: the time in the oldest unmatched id (`snowflakeToMs`) minus `SYNC_CREATED_AT_LEAD_BUDGET_MS`.
- No index: this runs for every deletion the bot sees, not only when a row matched, so it was measured. A full scan takes 6 to 9 ms on dev (1,680 rows); prod holds about 1,714 rows by the database's estimate (not timed there). Update the schema comment above `deletedAt` that says the scan runs only when a deletion was found.
- `unmatched` in the response keeps its meaning: the bot uses it to retry young ids.
- PluralKit: when it reposts a message, the original id arrives here as deleted. Clear the quote anyway, with no lookup: a quote kept under the original id would never be cleared when the copy is deleted later.
- Not covered: a quote stored after the deletion was handled, beyond the bot's one retry after 10 seconds. That belongs with TASK-1988.
<!-- SECTION:DESCRIPTION:END -->
