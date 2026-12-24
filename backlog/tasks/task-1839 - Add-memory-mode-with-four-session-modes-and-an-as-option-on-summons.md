---
id: TASK-1839
title: Add /memory mode with four session modes and an as option on summons
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-21T23:28:23Z'
updated_date: '2026-12-24T09:12:01Z'
labels:
  - area:bot-client
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1801000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two independent toggles plus a summon option sharing one of their names are hard to explain. Owner ruling 2026-12-20: four modes, one at a time (Fresh, Off the record, Incognito, Stranger; Stranger is summon-only).

What: /memory mode set and status; the as option replaces incognito on /chime-in and /random with the old value still accepted for one release; live older sessions map across; the older commands stay one release with a pointer line; confirmation shows a live countdown and one ended line appears on the next reply; docs and policy updated. User-facing wording is reviewed before merge.

Acceptance: one mode at a time; stricter setting wins when all-characters and one-character sessions overlap; depends on TASK-1836 and TASK-1838; ships one release after TASK-1838. Out of scope: the persistent per-character setting (doc-46), which would sit under these session modes.
<!-- SECTION:DESCRIPTION:END -->
