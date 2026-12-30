---
id: TASK-2021
title: >-
  Post-deletion quotes and forwards of departed users: suppress new capture or
  state point-in-time scope
status: To Do
assignee: []
created_date: '2026-12-30T00:54:20Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1979000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: after account deletion, the departed user's messages stay on Discord. Replying to or forwarding one later stores a new `referencedMessages` or `forwardedFrom` entry with their id, name, and content, whereas `erased_entity_suppressions` suppresses erased facts for 90 days.

What: decide with Lila whether to suppress post-deletion quotes and forwards via `erased_entity_suppressions` or state in `docs/legal/PRIVACY_POLICY.md` that quote removal covers what is stored at deletion time. Flagged in PR #3194 review finding 4.

Acceptance: either post-deletion suppression with tests or approved point-in-time policy wording is merged.
<!-- SECTION:DESCRIPTION:END -->
