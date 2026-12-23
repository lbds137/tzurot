---
id: TASK-1914
title: Repair the facts that older evidence retired before the newest-evidence rule
status: To Do
assignee: []
created_date: '2026-12-23T19:06:58Z'
labels:
  - area:ai-worker
  - size:M
  - state:dependent
dependencies:
  - TASK-1910
priority: medium
ordinal: 1873000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: before PR 3055, an older conversation processed late could retire a newer fact. A read-only prod count on 2026-12-23 found 144 retired facts whose replacement has older evidence, 128 of them retired in July 2026 and 112 of those by more than a day. The rule stops new cases and does not repair these.

What: once PR 3055 is live in prod (release 3.2.0), count again with docs/local/task-1910-dates.ts (local only, counts only) and split the result into real cases and expected ones. Expected: a statement kept as history keeps its old date and can still retire an older conflict. In the same run, count forgotten facts with no superseded_at; a reworded statement matching one of those is always dropped. Then propose the repair and ask Lila, because it changes prod data and what characters say. Self-pointing facts belong to TASK-1788.

Acceptance: a recount from after the release is on this card, Lila has ruled on the repair, and the repair ran in dev first, or the card says why none is needed.
<!-- SECTION:DESCRIPTION:END -->
