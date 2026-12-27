---
id: TASK-1974
title: 'Account deletion: check that every stored copy of a person is covered'
status: To Do
assignee: []
created_date: '2026-12-27T16:35:45Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1932000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deletion should remove what the bot keeps about a person wherever it is stored, facts included.

What: read AccountDeletionService and AccountEraserService against the current schema and close any difference.

Acceptance: a test per table or store that holds personal content.
<!-- SECTION:DESCRIPTION:END -->
