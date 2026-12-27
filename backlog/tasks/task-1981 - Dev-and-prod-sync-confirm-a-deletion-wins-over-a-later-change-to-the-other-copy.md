---
id: TASK-1981
title: >-
  Dev and prod sync: confirm a deletion wins over a later change to the other
  copy
status: To Do
assignee: []
created_date: '2026-12-27T16:46:19Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1939000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the sync compares the deletion time with updated_at, so a later write to the other copy might bring a deleted row back. Not confirmed that anything makes such a write.

What: look for a real writer first; if there is one, compare with created_at instead.

Acceptance: the finding is written here, with a test if the code changes.
<!-- SECTION:DESCRIPTION:END -->
