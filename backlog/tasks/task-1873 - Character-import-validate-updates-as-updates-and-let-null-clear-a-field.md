---
id: TASK-1873
title: 'Character import: validate updates as updates, and let null clear a field'
status: To Do
assignee: []
created_date: '2026-12-23T06:31:44Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1833000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Owner ruling C9 on TASK-591: check ownership first, then the schema. Owner ruling 2026-09-13 on TASK-970: one-line comment that null means skip.

What:

- [ ] TASK-591: Character import validates the update path against PersonalityCreateSchema
  Acceptance: the update path is validated against PersonalityUpdateSchema, with a test asserting a payload valid under Update but invalid under Create reaches updatePersonality; and whichever error-precedence behaviour is chosen is pinned by a test.
- [ ] TASK-970: Bot-client import builder collapses an explicit null to undefined for every nullable field, so a re-import never clears
  Acceptance: either the ruling is recorded at the builder as a comment and the task closes, or a re-import with a null field clears the stored value and a test pins it.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
