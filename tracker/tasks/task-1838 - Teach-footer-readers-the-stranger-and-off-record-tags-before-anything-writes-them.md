---
id: TASK-1838
title: >-
  Teach footer readers the stranger and off-record tags before anything writes
  them
status: Done
assignee: []
created_date: '2026-12-21T23:26:35Z'
updated_date: '2026-12-22T01:41:02Z'
labels:
  - area:common-types
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1800000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: each service carries its own copy of the footer vocabulary, so a tag must be readable one release before it is written or it can be fed back to the model as reply text.

What: a read-only vocabulary list for stranger and off-record (words and emoji without variation selectors) that feeds the strip patterns and footerHasModeTag; Chime In treats both as no-trace. Add a table test of every tag form ever written, both styles, both positions, through every consumer.

Acceptance: removing any table entry reddens its row; nothing writes the new tags.
<!-- SECTION:DESCRIPTION:END -->
