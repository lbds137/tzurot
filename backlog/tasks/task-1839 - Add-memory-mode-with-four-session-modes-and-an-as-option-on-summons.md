---
id: TASK-1839
title: Add /memory mode with four session modes and an as option on summons
status: Done
assignee: []
created_date: '2026-12-21T23:28:23Z'
updated_date: '2026-12-26T21:19:19Z'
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

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-24: Slice 4 merged (PR #3089, 1a9c3ba01): /memory mode set|status, old /memory fresh and /memory incognito commands repointed for one release, ended-line footer reader. Remaining: privacy-policy lines naming the new modes (Needs Lila) and one-release-later removal of old commands.
2026-12-26: Privacy policy updated and merged (PR #3112, 3b4194635). Remaining one-release-later removal of deprecated commands moved to TASK-1962 (Deferred, trigger after:2027-01-15). Closed TASK-1839.
<!-- SECTION:NOTES:END -->
