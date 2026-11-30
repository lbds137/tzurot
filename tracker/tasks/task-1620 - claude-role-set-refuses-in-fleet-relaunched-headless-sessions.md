---
id: TASK-1620
title: claude-role --set refuses in fleet-relaunched headless sessions
status: To Do
assignee: []
created_date: '2026-11-30T19:01:00Z'
labels:
  - area:deck-platform
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1606000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a fleet-relaunched session (SYG_ROLE_HEADLESS=1) cannot stamp its own role file; on 11-30 the stamp fell back to a hand edit copying the format of the tool, one wrong copy away from format drift.
What: decide the mechanism (a flag or env the tool accepts for non-interactive stamping, or route headless stamping through the Deck), implement it, extend or add the probe if the guard registry covers it.
Acceptance: claude-role --set succeeds from a SYG_ROLE_HEADLESS=1 session with no hand edit.
Promote when: the next fleet relaunch needs a stamp, or the next deck-platform touch.
<!-- SECTION:DESCRIPTION:END -->
