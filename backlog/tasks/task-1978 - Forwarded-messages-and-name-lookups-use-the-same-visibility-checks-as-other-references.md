---
id: TASK-1978
title: >-
  Forwarded messages and name lookups: use the same visibility checks as other
  references
status: Done
assignee: []
created_date: '2026-12-27T16:41:49Z'
updated_date: '2026-12-28T10:10:36Z'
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

What: the name lookups, UserReferenceResolver and BatchResolvers in ai-worker. Forwarded messages and the smaller leftovers moved to their own tasks (2026-12-28).

Acceptance: tests that match the existing reference-path tests.

Shipped in PR #3161: only imported mentions are rewritten to a name; every other @ form stays as written.
<!-- SECTION:DESCRIPTION:END -->
