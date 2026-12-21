---
id: TASK-1840
title: >-
  Apply the shared stored-turn mode filter to the voice-probe miner and the
  prompt-rebuild eval
status: To Do
assignee: []
created_date: '2026-12-21T23:33:55Z'
labels:
  - area:tooling
  - size:S
  - state:dependent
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
