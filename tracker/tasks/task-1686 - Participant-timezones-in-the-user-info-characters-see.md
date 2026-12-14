---
id: TASK-1686
title: Participant timezones in the user info characters see
status: To Do
assignee: []
created_date: '2026-12-06T09:53:53Z'
updated_date: '2026-12-14T21:15:11Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1659000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila request 2026-12-05 23:26 (via Deck), target beta.257: "add a piece to the user information characters get in their system prompt to include their timezone. so the character knows not just the current user's local time but everyone's time zone too for calibration". Today only the current user's timezone (ContextStep userTimezone) shapes prompt timestamps.
What: each participant's user info carries their timezone when they set one; a user with none shows nothing (no guess).
OWNER RULING 2026-12-06 (AUQ): include the timezone for every participant who has set one, group chats included; no opt-out in this unit (one can follow if a user asks).
Source: docs/local/deck-findings-1205-tz.md.
Acceptance: participant blocks render the timezone when set and nothing otherwise; pinned by a prompt-render test.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
OWNER RULING 2026-12-14 (AUQ): make User.timezone NULLABLE (null = never set) with existing UTC rows backfilled to null; render the participant timezone only when non-null; every reader of user.timezone defaults null to UTC.
<!-- SECTION:NOTES:END -->
