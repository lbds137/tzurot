---
id: TASK-1972
title: Leave quoted messages out of fact extraction
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-27T16:33:17Z'
updated_date: '2026-12-27T17:06:57Z'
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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Decisions 2026-12-27: typed quote lines on the user side are dropped too, as the prompt render does (MEM-ARCH-003). In a forced re-extraction an episode that cannot be separated is skipped, so its facts stay; in a mixed group a fact citing both keeps only the skipped episode as its source. In a normal mixed group new facts also cite the episode that was left out. Forward-only: existing facts are not changed. Dev count with the shipped helper: 18 of 46126 left out, 0 with the marker left, 527 with a typed quote line. Forwarded messages are part of TASK-1975.
<!-- SECTION:NOTES:END -->
