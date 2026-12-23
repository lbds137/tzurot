---
id: TASK-1664
title: >-
  pre-push deferred-refs sweep is O(files x tasks) on release diffs and times
  out bounded pushes
status: To Do
assignee: []
created_date: '2026-12-05T02:37:41Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1637000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: measured 2026-12-04 - on the beta.256 release push (132 commits, 304 files) the pre-push dev:deferred-refs sweep enumerates every changed file x its referencing tasks (~200 file rows, thousands of task refs); an owner-side ! push hit its 2-minute cap and died mid-sweep (output stops inside the sweep, no ref update). Every large release push pays this.
What: bound the sweep on large diffs - cap per-file task enumeration, skip the sweep or summarize above a diff-size threshold, or scope the file set - and keep the docs-only single-file path fast.
Acceptance: a synthetic 300-file release-shaped diff completes the pre-push deferred-refs stage in bounded time; output above a threshold prints a summary row, not per-file lists; a test pins the threshold behavior.
Found by: Deck timing the 2026-12-04 owner push (2-minute kill mid-sweep).
<!-- SECTION:DESCRIPTION:END -->
