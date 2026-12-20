---
id: TASK-1814
title: Retain shared characters for other users when owner deletes them
status: To Do
assignee: []
created_date: '2026-12-20T18:29:05Z'
labels:
  - area:api-gateway
  - area:bot-client
  - size:M
  - state:owner
dependencies: []
priority: medium
ordinal: 1777000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Deleting a character currently cascades through every user's history, memories, and facts on one click. Owner ruling (2026-12-20, matching TASK-322): keep characters other people have used.

What: when other users have data with a character, remove the owner's access and delete only the owner's own history and memories while retaining the character and other users' data; characters with no other users delete as today. Requires owner-approved short plan before implementation covering post-keep control (edits, avatar, visibility), owner confirmation wording, alignment with account deletion, and private owner content.

Acceptance: approved plan followed by gateway/bot-client implementation and tests for both shared (retained) and unused (deleted) characters.

Owner question: Before building, approve the short design plan covering: (1) who controls a retained character afterward (edits, avatar, visibility), (2) what the owner's confirmation screen says, (3) how this aligns with whole-account deletion (which currently deletes owned characters for everyone), and (4) what an owner can do if a retained character contains something private about them.

Recommendation: Follow TASK-322's retention model (transfer/unassign ownership so bot owner / moderation holds control, lock visibility to existing users or read-only archival, align whole-account deletion to the same keep-for-others rule, and document a bot-owner removal request path for private owner content); send the short plan for approval before coding.
<!-- SECTION:DESCRIPTION:END -->
