---
id: TASK-1777
title: A stream error with a code but no message can end as an empty reply
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-17T20:10:00Z'
updated_date: '2026-12-20T03:23:24Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1741000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the user would see an empty reply instead of an error or a retry. Found by reading the code on 2026-12-17; not reproduced at runtime.

openRouterStreamReassembly.ts:85-92: keepsStatusClassification checks only that `code` is a number, while OpenRouterFetch.ts:529 trySurfaceOkErrorBody returns null for a body without a message. So a code-429 event with no message can come out as an empty 200.

Fix: require a string message in keepsStatusClassification (or give the surfacing path a default message), and add a unit test with a code and no message that fails before the fix.
<!-- SECTION:DESCRIPTION:END -->
