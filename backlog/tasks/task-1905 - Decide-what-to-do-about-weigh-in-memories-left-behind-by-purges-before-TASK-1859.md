---
id: TASK-1905
title: >-
  Decide what to do about weigh-in memories left behind by purges before
  TASK-1859
status: Ruled Out
assignee: []
created_date: '2026-12-23T15:05:13Z'
updated_date: '2026-12-23T17:51:01Z'
labels:
  - area:api-gateway
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1864000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: until TASK-1859 ships, a history purge leaves the memory of an untriggered turn (weigh-in, chime-in) live, because that memory holds no message ids. TASK-1859 fixes new purges only: it works from the history rows of the purged scope, and those rows are already gone for an earlier purge. Found by reading the code; no leftover memory was looked for in a database.

The catch: a leftover looks the same as a memory whose history aged out through normal retention, which is meant to be kept (memoryDeletionPropagation.ts, header). The only record that tells them apart is the purge log line (Hard delete completed, with channel, scope and time), and only as far back as the logs are kept.

Owner question: Should weigh-in memories left behind by purges made before the fix be cleaned up?
Recommendation: No bulk cleanup - it would also delete memories people never asked to remove; anyone affected can delete them through the memory commands. Purging again does not reach them: the sweep starts at the oldest remaining history row, and they are older.

Acceptance: the decision is recorded here. If the answer is yes, first count the purges the logs still show, then clean up only those channels, up to each purge time.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner ruling 2026-12-23 (AskUserQuestion): no bulk cleanup. A leftover cannot be told apart from a memory that is meant to outlive its history, so a cleanup would also delete memories nobody asked to remove. Anyone affected can delete them with the memory commands.
<!-- SECTION:NOTES:END -->
