---
id: TASK-1933
title: Retire the old incognito marks on stored turns
status: To Do
assignee: []
created_date: '2026-12-24T02:33:55Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1891000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: each stored turn carries its privacy mode twice, as turnMode and as the older incognito and incognitoKind marks, and readers take the stricter of the two. TASK-1835 finished moving the pipeline to turnMode, so the old marks are now duplicates that every new writer has to keep in step.

What: first make the two retroactive patches write turnMode as well: markHistoryWindowIncognito (RETROACTIVE_INCOGNITO_PATCH in messageMetadataMerge.ts) and markTriggerUserRowsIncognito (conversationAssistantMessage.ts). Per the TASK-1835 notes they write only the old marks. Then stop writing the old marks, and stop reading them once rows from before turnMode are backfilled or have aged out.

Acceptance: both patches write turnMode, with a test each; no writer sets incognito or incognitoKind; a count on dev and prod shows no live row that has only the old marks before the readers drop them.
<!-- SECTION:DESCRIPTION:END -->
