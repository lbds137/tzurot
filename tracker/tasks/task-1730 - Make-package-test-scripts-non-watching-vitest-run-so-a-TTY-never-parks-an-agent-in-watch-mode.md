---
id: TASK-1730
title: >-
  Make package test scripts non-watching (vitest run) so a TTY never parks an
  agent in watch mode
status: To Do
assignee: []
created_date: '2026-12-09T17:37:09Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1701000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: 13 package test scripts are bare `vitest` (cache-invalidation, clients, common-types, config-resolver, conversation-history, embeddings, identity, test-factories, test-utils, ai-worker, api-gateway, bot-client, website); vitest enters watch mode when stdin is a TTY and CI is unset, and agent sessions have hung there (the role-file trap line exists because of it). packages/tooling already uses `vitest run`, and most packages already define a separate test:watch script.
What: set each listed package test script to `vitest run`; add test:watch where a package lacks one; check turbo.json and any caller that passes --run or relies on watch.
Acceptance: every workspace test script is `vitest run` (or not vitest); pnpm --filter <pkg> test exits on its own under a TTY.
<!-- SECTION:DESCRIPTION:END -->
