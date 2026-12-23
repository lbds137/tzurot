---
id: TASK-1704
title: >-
  Owner call: reroll duplicate detection against the replaced reply, and its
  usage row
status: To Do
assignee: []
created_date: '2026-12-06T16:33:39Z'
labels:
  - area:ai-worker
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1676000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1604 retro found two unstated product rules for reroll. Duplicate detection: GenerationStep.ts:261-265 compares against recent assistant messages from the hydrated history, and a reroll drops the replaced reply from that history (channelHistoryHydration.ts:85-88 excludeRowIds), so a reroll can regenerate the same text it replaced without the detector noticing (code-read, not runtime-confirmed). Usage: AIJobProcessor.ts:384-387 calls logUsage after any successful generation with a user id, with no reroll branch, so every successful reroll writes its own usage row (AIJobProcessor.ts:473) and the replaced reply keeps its row.
What: decide both rules, then pin them with the TASK-1700 real-chain test for Reroll.
Owner question: Should a reroll be checked for duplication against the reply it replaces, and should a reroll write its own usage row?
Recommendation: Keep the usage row as is (a reroll is a real billed generation) and add the replaced reply to the duplicate comparison - the point of a reroll is a different answer.
<!-- SECTION:DESCRIPTION:END -->
