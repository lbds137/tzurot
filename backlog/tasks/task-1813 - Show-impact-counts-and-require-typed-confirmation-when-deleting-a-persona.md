---
id: TASK-1813
title: Show impact counts and require typed confirmation when deleting a persona
status: In Progress
assignee:
  - '@tzurot-b'
created_date: '2026-12-20T18:28:07Z'
updated_date: '2026-12-25T06:52:27Z'
labels:
  - area:bot-client
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1776000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Deleting a persona cascades through conversation_history, memories (including locked memories), memory_facts, digests, and history configs, yet the confirmation prompt only mentions clearing overrides and uses a single-click button.

What: display counts of messages, memories, and locked memories on the confirmation screen, switch persona deletion to the typed-phrase confirmation flow (locked memories remain deletable via this flow), and clean up any orphaned pending_memories rows for the deleted persona.

Acceptance: unit/component tests verify counts returned by gateway, typed-phrase confirmation flow in bot-client, and pending_memories cleanup.
<!-- SECTION:DESCRIPTION:END -->
