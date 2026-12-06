---
id: TASK-1686
title: Participant timezones in the user info characters see
status: To Do
assignee: []
created_date: '2026-12-06T09:53:53Z'
labels:
  - area:ai-worker
  - size:M
  - state:owner
dependencies: []
priority: medium
ordinal: 1659000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila request 2026-12-05 23:26 (via Deck), target beta.257: "add a piece to the user information characters get in their system prompt to include their timezone. so the character knows not just the current user's local time but everyone's time zone too for calibration". Today only the current user's timezone (ContextStep userTimezone) shapes prompt timestamps.
What: each participant's user info carries their timezone when they set one; a user with none shows nothing (no guess).
Owner question: in group chats a character could repeat one user's timezone to others - include every participant's timezone anyway?
Recommendation: include it - users set a timezone themselves, it is coarse (a region, not a location), and the character already sees names and message times; a per-user opt-out can follow if anyone asks.
Source: docs/local/deck-findings-1205-tz.md.
Acceptance: participant blocks render the timezone when set and nothing otherwise; pinned by a prompt-render test.
<!-- SECTION:DESCRIPTION:END -->
