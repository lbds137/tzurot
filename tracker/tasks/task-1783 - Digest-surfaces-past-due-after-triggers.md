---
id: TASK-1783
title: 'Digest surfaces past-due after: triggers'
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-18T03:29:21Z'
updated_date: '2026-12-19T23:19:32Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1746000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the after: trigger check is presence-only — AFTER_TRIGGER_PATTERN accepts impossible dates like 2027-13-45 and never notices a trigger date already in the past, so the one Deferred signal the tooling can check mechanically goes stale silently (claude-review finding 4 on PR 2955).
What: validate the date format in checkDeferredTasks, and when an after: date is earlier than today, surface it in the digest header beside the deferred count (N deferred, M triggers fired).
Acceptance: a task carrying a past after: date shows in the digest as fired; an invalid date is flagged by checkDeferredTasks; unit tests pin both.
Promote when: 2027-02-01 (first minted trigger date) or any tooling PR touching the digest.
<!-- SECTION:DESCRIPTION:END -->
