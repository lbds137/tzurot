---
id: TASK-1980
title: Apply message edits to memory when they happen, not at the next turn
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T16:45:19Z'
updated_date: '2026-12-29T07:00:33Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1938000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: an edit reaches stored history and memory the next time someone triggers the character in that channel. Without a later turn it never does.

What: a raw edit listener beside MessageDeleteReporter, sending the edit to the sync path that already applies it.

Acceptance: an edit with no later turn changes the stored text.
<!-- SECTION:DESCRIPTION:END -->
