---
id: TASK-1879
title: >-
  Plain-webm references: check the transcript cache first and make the guards
  self-contained
status: To Do
assignee: []
created_date: '2026-12-23T06:33:46Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1839000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1124: Plain-webm reference path: make the voice promotion and transcript guards self-contained
  Acceptance: the promotion is correct with the upstream File filter removed (a test proves it); one predicate definition; an own-persona A/V plain webm case is pinned by a test.
- [ ] TASK-1125: Transcript cache is checked only after the plain-webm sniff downloads the file
  Acceptance: a cached plain webm transcript is served with zero fetches on both paths, pinned by a test per path; or a recorded measurement showing the repeat rate is too low to matter, with the task closed on that data.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
