---
id: TASK-1828
title: Real-chain test for fact retirement after multi-persona memory delete
status: To Do
assignee: []
created_date: '2026-12-21T07:25:12Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1791000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: memory purge, batch delete and forget now span every owned persona; propagateDeletionToFacts is a persona-independent sweep pinned only by a call-count unit assertion.
What: a PGLite component test deleting memories across two owned personas and asserting derived facts are retired and another user facts are untouched.
Acceptance: test red when the sweep is skipped, green after revert.
<!-- SECTION:DESCRIPTION:END -->
