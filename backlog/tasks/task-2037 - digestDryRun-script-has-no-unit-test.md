---
id: TASK-2037
title: digestDryRun script has no unit test
status: In Progress
assignee:
  - tzurot-b
created_date: '2027-01-01T05:18:47Z'
updated_date: '2027-01-01T19:20:51Z'
field_updated_at:
  status: '2027-01-01T19:20:51.734Z'
  assignee: '2027-01-01T19:20:51.734Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1994000
workflow_history:
  - at: '2027-01-01T19:20:51Z'
    from: To Do
    status: In Progress
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: carried review low from PR #3018 round 1 (picked up by the prompt-replay thinking-capture PR's Residue section). `services/ai-worker/src/scripts/digestDryRun.ts` shows 0 percent unit coverage now that the exclusion hiding it is gone.

What: add a small unit test covering the main dry-run path, DB boundary mocked.

Acceptance: the script imports and its core path runs under vitest with the boundary mocked.
<!-- SECTION:DESCRIPTION:END -->
