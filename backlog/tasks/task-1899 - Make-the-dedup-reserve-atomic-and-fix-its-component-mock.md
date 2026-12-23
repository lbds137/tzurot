---
id: TASK-1899
title: Make the dedup reserve atomic and fix its component mock
status: To Do
assignee: []
created_date: '2026-12-23T06:30:53Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1831000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Do both in one PR: the mock must match the shape the atomic reserve uses. SET NX EX GET needs a new enough Redis; probe the Railway version first. Keep the hash in release() outside the try.

What:

- [ ] TASK-582: AIRoutes.component.test.ts mocks a deduplicationCache shape that never existed
  Acceptance: the mock shape matches the real module, and a happy-path /generate case can be added to the component file without touching the mock. Source: PR 2085 review round 3, Low.
- [ ] TASK-583: Collapse the dedup reserve SET-then-GET into one atomic SET NX EX GET
  Acceptance: reserve is a single round trip with no retry loop, the expired-race throw branch is gone, and the existing reserve tests still pass with the mock updated to the new call shape. Source: PR 2085 review round 3, Low - non-blocking, current implementation is correct.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
