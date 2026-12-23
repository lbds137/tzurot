---
id: TASK-1920
title: Stop removing or losing a memory because two exchanges have the same text
status: To Do
assignee: []
created_date: '2026-12-23T23:03:07Z'
labels:
  - area:memory
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1879000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: memory and pending ids are hashes of the exchange text, so two exchanges with identical text share one memory row. Read in the code, not reproduced (TASK-1869):
- Removing one of the two exchanges removes the memory of the other.
- Edit Response rewrites the text of a waiting pending row in place. The retry then stores the memory under an id that differs from the one an earlier reroll plan or job result named, so that plan cannot find it.

Related: TASK-1591 (late reroll abort) and TASK-1595 (reroll revive) are reroll cases of the same shared id. Fix them together if one change can cover all.

What: check which exchange owns a memory before removing it. Do not report the existing pending id on a unique violation: that was considered and rejected, because an abort would then delete a pending row owned by another live exchange.

Acceptance:
- A component test: two exchanges with identical text, one deleted, the memory of the other stays.
- A component test: a pending row edited before its retry is still found by a later reroll.
<!-- SECTION:DESCRIPTION:END -->
