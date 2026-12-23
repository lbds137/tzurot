---
id: TASK-1816
title: Propagate user message edits to long-term memory and extracted facts
status: To Do
assignee: []
created_date: '2026-12-20T18:31:05Z'
labels:
  - area:conversation-history
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1779000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ConversationSyncService.applyEdits updates conversation_history content when a user edits their Discord message, but leaves the corresponding long-term memory, pending memory row, and extracted facts holding the original text.

What: when sync applies an edit to a user row, rewrite the user half of the linked exchange memory and pending row (skipping locked memories with a log line), retire facts sourced from that memory, and clear factsExtractedAt so facts are re-extracted from the edited text.

Acceptance: unit/component tests verify memory user-half rewrite, locked-memory skip, fact retirement, and re-extraction trigger.
<!-- SECTION:DESCRIPTION:END -->
