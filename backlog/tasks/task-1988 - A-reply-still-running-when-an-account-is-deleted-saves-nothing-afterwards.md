---
id: TASK-1988
title: A reply still running when an account is deleted saves nothing afterwards
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T20:26:58Z'
updated_date: '2026-12-29T13:46:01Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1946000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deletion runs once. Work that was already queued, generating or waiting for a retry should end there too.

What: in the memory store path (LongTermMemoryService) and the pending_memories retry (PendingMemoryProcessor), treat a missing persona as deleted: write no pending row, and remove one that exists. Skip the diagnostic row when the user is gone. Read from the code, not reproduced: run the whole chain in a test first, because the ids of a new account are the same as before.

Acceptance: a test removes the persona between generation and storage and finds no memory, pending or diagnostic row; a retry with a missing persona drops its row.
<!-- SECTION:DESCRIPTION:END -->
