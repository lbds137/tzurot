---
id: TASK-1935
title: Edits a person makes to a PluralKit copy do not reach the stored message
status: To Do
assignee: []
created_date: '2026-12-24T03:58:21Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1893000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since TASK-1858 the sync skips the edit pass for a user row that was moved to a PluralKit copy (isMovedUserRow in ConversationSyncService.ts), because its two ids are one message and its stored text can carry proxy tags the copy lacks. So a later edit of the copy is not picked up, and the character keeps seeing the old text.

What: compare the observed copy with the text the copy had when the row was moved, and take over a real edit without treating the missing proxy tags as one.

Acceptance: a component test edits the copy after the move and finds the new text stored; a second one shows an unedited copy with stripped tags changes nothing.
<!-- SECTION:DESCRIPTION:END -->
