---
id: TASK-1784
title: >-
  Upgrade TASK-1780-minted after: review dates to checkable triggers where
  natural
status: To Do
assignee: []
created_date: '2026-12-18T12:56:58Z'
labels:
  - area:backlog
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1747000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: dp TASK-935 shipped checkable trigger forms (PR 265, 66da458f): task:<repo>:TASK-N done + touches:<repo>:<path>. The 61 event-only watches TASK-1780 M2 (7c52a788c) converted to Deferred carry minted after:2027-03-15 review dates that only self-review in 2027-03; touches: now makes file-watch and task-wait shapes mechanically expressible, so converted tasks can auto-resolve instead of waiting.
What: list the 61 (git show 7c52a788c --name-only); for each, rewrite the trigger where a natural companion form exists (file-touch watches -> touches:tzurot:<path>; waits on a task closing -> task:tzurot:TASK-N done); leave after: standing on tasks with no mechanical form. Acceptance: no event:-only triggers anywhere (already true, grep-verified 12-18); converted tasks resolve via the fleet check; every remaining after: date is deliberate with a one-line reason.
<!-- SECTION:DESCRIPTION:END -->
