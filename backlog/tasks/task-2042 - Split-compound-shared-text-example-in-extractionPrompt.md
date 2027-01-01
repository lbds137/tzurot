---
id: TASK-2042
title: Split compound shared-text example in extractionPrompt
status: To Do
assignee: []
created_date: '2027-01-01T22:33:49Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1999000
workflow_history:
  - at: '2027-01-01T22:33:54Z'
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: extractionPrompt.ts:91 gives a compound model example (shared lyrics AND said it fits them) right before the one-fact rule at :96, so extractors may copy the compound shape - the root cause of the compound-expectation class the 3219 review kept sweeping. Action: split the example into two one-fact statements. From PR 3219 review round 2 finding 5.
<!-- SECTION:DESCRIPTION:END -->
