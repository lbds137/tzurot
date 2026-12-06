---
id: TASK-1684
title: Admin global pointer changes (free-default, defaults) leave no audit trail
status: To Do
assignee: []
created_date: '2026-12-06T09:52:33Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1657000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the prod free-default pointer was Gemma 4 31B (Free) from at least 2026-12-03 until Lila re-pointed it to GLM 5.3 Flash (slot=both) at 12-05 11:02Z; the earlier switch to Gemma predates log retention and Lila does not remember setting it. Only writers (per Deck): /preset global free-default and the June 2026 pointer migration. Nothing records who changed a global pointer, when, or from what.
What: an append-only record (actor Discord id, pointer, old -> new, timestamp) for every admin global-config pointer write, readable by the owner.
Source: docs/local/deck-free-tier-findings-1205.md item 5.
Acceptance: every pointer write path appends a row; a test per writer.
<!-- SECTION:DESCRIPTION:END -->
