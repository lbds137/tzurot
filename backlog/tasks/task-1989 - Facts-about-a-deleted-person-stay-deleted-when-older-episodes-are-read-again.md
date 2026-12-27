---
id: TASK-1989
title: Facts about a deleted person stay deleted when older episodes are read again
status: To Do
assignee: []
created_date: '2026-12-27T20:27:56Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1947000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: account deletion removes facts tagged with the person's name once. Episodes that belong to other people stay, and fact extraction may read them later (a waiting batch, a retry, a backfill).

What: decide between saying this plainly in the privacy policy and a check when facts are saved (for example a time-limited salted hash of the deleted names). Also look at facts tagged with a kind other than user. First measure on dev how often such tags occur. Policy wording goes with TASK-1969 and needs the owner.

Acceptance: the choice and its reason are written here; if code is built, a test deletes a person, extracts an older episode that names them, and finds no fact tagged with them.
<!-- SECTION:DESCRIPTION:END -->
