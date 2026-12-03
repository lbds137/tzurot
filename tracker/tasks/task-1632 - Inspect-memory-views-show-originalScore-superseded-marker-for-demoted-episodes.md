---
id: TASK-1632
title: >-
  Inspect memory views: show originalScore + superseded marker for demoted
  episodes
status: To Do
assignee: []
created_date: '2026-12-02T22:12:11Z'
updated_date: '2026-12-02T22:14:51Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1616000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: claude-review on PR #2868 (finding 6, nit): DiagnosticMemoryEntry now carries originalScore + superseded, but the /inspect memory views (bot-client inspect/views.ts, memoryInspectorState.ts) still sort and display score only, so a demoted episode reads as low raw similarity — the misreading the diagnostic fields exist to prevent. What: in the inspect memory views, render the pre-penalty score and a superseded marker alongside the post-penalty score (e.g. score 0.68 (sup, raw 0.82)) or an equivalent compact form. Acceptance: a demoted episode is visibly distinguishable from a genuinely-low-similarity note in the /inspect memory view. PR #2868 disposition: filed (user-visible display, not widened into this ai-worker PR). Round-5 addition: the task also covers the diagnostic-vs-prompt ORDER mismatch on the no-fact-retriever arm — diagnostics record pre-regroup order while the prompt renders post-regroup order (comment in factRetrievalHelper.ts else arm); the display fix should not present diagnostic order as prompt order.
<!-- SECTION:DESCRIPTION:END -->
