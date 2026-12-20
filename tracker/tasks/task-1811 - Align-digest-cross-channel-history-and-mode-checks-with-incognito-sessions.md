---
id: TASK-1811
title: Align digest, cross-channel history, and mode checks with incognito sessions
status: Done
assignee: []
created_date: '2026-12-20T18:25:43Z'
updated_date: '2026-12-20T22:32:25Z'
labels:
  - area:ai-worker
  - area:conversation-history
  - area:bot-client
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1774000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Recent-days digest queries, cross-channel history filtering, mode-store error handling, and offline memory/golden tooling need uniform handling for incognito turns.

What: (1) exclude incognito rows from digest selection and generation queries; (2) align cross-channel history filtering across incognito kinds; (3) tag triggering user rows when an incognito session result returns; (4) fail closed with a standard retry notice if the mode store cannot be read; (5) exclude incognito rows in LTM backfill and apply owner-only scoping in golden conversation/attachment miners.

Acceptance: unit/component tests cover digest exclusion, cross-channel filtering of user and assistant rows, mode-store failure handling, and tooling filters.
<!-- SECTION:DESCRIPTION:END -->
