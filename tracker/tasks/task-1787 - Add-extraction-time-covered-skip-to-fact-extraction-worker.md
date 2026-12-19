---
id: TASK-1787
title: Add extraction-time covered-skip to fact-extraction worker
status: To Do
assignee: []
created_date: '2026-12-19T05:27:17Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1750000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the worker has no covered-check at extraction time - an episode already cited by memory_facts gets re-extracted when a second overlapping window runs. Observed 12-18: stale WS6 window d0c186f4 (6 episodes) completed 21:13 EST and re-extracted 6 episodes the WS2 windows had already covered, writing two fact passes per episode (~15-18 rows each vs ~8-10 single-pass).
What: at job start (or per group), query cited source_memory_ids for the payload episodes and skip those groups; shrink the payload the way the busy-delay path already does (the remainingMemoryIds shape exists in factExtractionSetup).
Acceptance: a window whose episodes are all cited completes written=0 with no model call; an overlapping window writes only its uncited episodes. Unit + component test pinning the skip.
<!-- SECTION:DESCRIPTION:END -->
