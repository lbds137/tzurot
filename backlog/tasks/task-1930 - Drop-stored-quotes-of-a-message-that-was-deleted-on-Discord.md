---
id: TASK-1930
title: Drop stored quotes of a message that was deleted on Discord
status: To Do
assignee: []
created_date: '2026-12-24T01:52:28Z'
updated_date: '2026-12-24T18:40:09Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1889000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a quoted message is copied onto the row that quoted it (packages/conversation-history/src/triggerReferenceWriter.ts) so later turns can show it. When the quoted message is later deleted on Discord, forgetDeletedMessages.ts hides its own row and memories but has no code for copies stored on other rows, so the quote can stay in the prompt until the quoting row expires. From reading the code; not reproduced.

What: first reproduce it with a component test. Then leave the copy out when its source is known to be deleted. Two places to compare: when history is read, beside filterHistoryMessageReferences in services/ai-worker/src/services/context/referenceScopeFilter.ts, or when the deletion is noticed. A message the bot never stored has no row to check; say in the PR what happens to those.

Acceptance:
- A test quotes a stored message, deletes the source, and the next prompt does not carry the quoted text.
- A quote whose source still exists is unchanged.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
- 2026-12-24: spec is ready (docs/local), but PR 3070 changes the same forgetDeletedMessages.ts; build this after 3070 merges.
<!-- SECTION:NOTES:END -->
