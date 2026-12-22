---
id: TASK-1840
title: >-
  Apply the shared stored-turn mode filter to the voice-probe miner and the
  prompt-rebuild eval
status: Done
assignee: []
created_date: '2026-12-21T23:33:55Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1802000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: these two operator tools read conversation history without the mode filter their siblings use (packages/tooling/src/prompt/mine-voice-probes.ts:207 and :234; services/ai-worker/src/services/eval/promptRebuildQueries.ts:181).

What: use the shared predicate from TASK-1834 in each query, or drop the candidate when its window holds such a row, matching mine-conversation-goldens.ts. State in the PR if the prompt-rebuild eval must keep them to stay faithful to production.

Acceptance: a no-trace row never reaches either output; one test per tool shown red. Depends on TASK-1834.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
TASK-1834 is merged, so this can start.

- Check two more readers for the same gap: `recentDaysDigestRetention.ts` and `backfill-thinking.ts`.
- From the PR 3010 review: `LEAVES_TRACE_WHERE` (`packages/common-types/src/services/storedTurnModeSql.ts`) is spread into a where clause, so it takes the caller's `OR`/`AND` keys. Make it nestable before a second caller uses it.
- Same review: a stored string `"true"` incognito mark is not read exactly as before, and `conversationLookup` works on schema-parsed metadata, so it can disagree with the SQL readers on such a row. Check whether any writer ever stored a string; if none did, record that and close the point.

Findings, 2026-12-22:

- `recentDaysDigestRetention.ts` needs no change: it only deletes digests, and its window check is wider than the selection on purpose, so a no-trace row can only delay a delete.
- `backfill-thinking.ts` needs no change, by reading: it only fills in memories that already exist and requires the reply text inside the memory, so a turn that wrote no memory is never a candidate.
- `LEAVES_TRACE_WHERE` still has one caller; making it nestable moved to TASK-1835.
- String `"true"` marks: no writer found in the current code or its history. Stored rows were not checked.
<!-- SECTION:NOTES:END -->
