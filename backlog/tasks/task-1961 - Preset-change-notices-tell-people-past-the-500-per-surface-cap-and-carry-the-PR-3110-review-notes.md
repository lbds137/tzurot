---
id: TASK-1961
title: >-
  Preset-change notices: tell people past the 500-per-surface cap, and carry the
  PR 3110 review notes
status: To Do
assignee: []
created_date: '2026-12-26T19:37:12Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1919000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 3110 (TASK-1922, merged as cc6940289) finds the people to notify with six reads of at most 500 rows each (PICKER_QUERY_LIMIT, services/api-gateway/src/services/presetChangeNotices.ts). Anyone past 500 on one read gets no notice; the only sign is the log line "Preset picker query hit take limit".

What: (1) reach everyone, by paging or one INSERT ... SELECT. (2) DiscordResponseSender.sendResponse: build the footer outside the send try, so a footer error is not reported as a send failure; the claim must still be released if it throws. (3) Name channel auto-replies and weigh-ins in the notice docs: they show the notice on purpose, because the owner ruling is each person's next reply.

Ruled out: a CHECK constraint on change_kind. Prisma cannot represent it, so it would show as drift, and the reader already deletes unknown kinds.

Acceptance: a PGLite test with more pickers than one page writes one notice for each; note 2 is fixed or ruled out in the PR body.
<!-- SECTION:DESCRIPTION:END -->
