---
id: TASK-1972
title: Leave quoted messages out of fact extraction
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-27T16:33:17Z'
updated_date: '2026-12-27T16:50:37Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1930000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a stored episode carries the text of a replied-to or linked message beside the turn itself. Facts should come from what the people in the turn said, not from the quoted text.

What: split the episode with splitMemoryContent before the extraction prompt is built. An episode without a quote is sent unchanged; one that cannot be split safely is left out of the prompt and still marked done.

Acceptance: tests pin each case, including a group where every episode is left out (no model call). Blocks the TASK-1901 full run, which waits for this in production.
<!-- SECTION:DESCRIPTION:END -->
