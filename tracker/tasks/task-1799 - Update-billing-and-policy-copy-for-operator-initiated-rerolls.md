---
id: TASK-1799
title: Update billing and policy copy for operator-initiated rerolls
status: To Do
assignee: []
created_date: '2026-12-20T16:34:30Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1762000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner ruling (2026-12-20): when the operator initiates a reroll of another user reply, bill the operator rather than the original user and add one policy line noting that the operator can edit and regenerate replies.

What: route billing for operator-initiated rerolls on another user reply to the operator account and draft one policy disclosure line (share exact wording with Deck for owner review before merging; coordinate with Tzurot A before editing rerollTurn.ts or PRIVACY_POLICY.md).

Acceptance: operator-initiated rerolls charge the operator account (pinned by unit tests) and owner-approved policy wording is added.
<!-- SECTION:DESCRIPTION:END -->
