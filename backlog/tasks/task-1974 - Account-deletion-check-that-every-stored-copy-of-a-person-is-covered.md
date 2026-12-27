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

Read of the deletion code against the schema, 2026-12-27 (code reading only, nothing run): every table is covered by a cascade or an explicit sweep, apart from the points filed as their own cards: replies still running, facts read again later, quotes stored with other people's messages, the feedback copy in the owner channel, TASK-1919 (Redis) and TASK-1823 (voices). Left for this card: facts about a person are matched by name alone (the tag sweep in AccountDeletionService), so check that a namesake keeps theirs, and the test per table.
<!-- SECTION:DESCRIPTION:END -->
