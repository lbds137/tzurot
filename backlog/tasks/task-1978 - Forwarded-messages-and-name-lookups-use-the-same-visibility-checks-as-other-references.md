---
id: TASK-1978
title: >-
  Forwarded messages and name lookups: use the same visibility checks as other
  references
status: To Do
assignee: []
created_date: '2026-12-27T16:41:49Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1936000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: forwarded messages and names looked up from text should follow the rules the other reference paths already follow.

What: forwardedMessageUtils in bot-client; UserReferenceResolver and BatchResolvers in ai-worker; then the smaller leftovers from the same review.

Acceptance: tests that match the existing reference-path tests.
<!-- SECTION:DESCRIPTION:END -->
