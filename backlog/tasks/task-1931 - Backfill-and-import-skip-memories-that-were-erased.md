---
id: TASK-1931
title: Backfill and import skip memories that were erased
status: Done
assignee: []
created_date: '2026-12-24T02:02:01Z'
updated_date: '2026-12-24T04:42:43Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1890000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: backfill-ltm.ts and import-conversation.ts (packages/tooling/src/memory) insert with ON CONFLICT DO NOTHING on a deterministic id. Today a forgotten memory keeps its row, and that row blocks the insert. Once the erase from TASK-1916 is on, the row is gone and a rerun of an old import brings the forgotten memory back as a normal one. The import reads a file, so its age does not matter.

What: make both tools leave out ids that were erased. sync_tombstones holds the id of each deleted memory, but only for its retention window, so check that window first and decide what covers an older file: a longer-lived record of erased ids, or a refusal to rerun an import older than the window without a flag.

Do this before FORGOTTEN_MEMORY_ERASE_ENABLED is turned on anywhere.

Acceptance:
- A component test erases a memory, reruns the import, and the memory stays gone.
- The case past the tombstone window has a stated answer, with a test.

Decision (Lila, 2026-12-24): if every memory of an imported file was deleted and the deletion records have expired, a rerun looks like a first import and would bring them back. The warning line the import tool already prints for that case is enough; deletion records are not kept longer.
<!-- SECTION:DESCRIPTION:END -->
