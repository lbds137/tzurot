---
id: TASK-1991
title: >-
  Feedback: remove the copy posted to the owner channel when the stored feedback
  is deleted
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T20:30:42Z'
updated_date: '2026-12-30T06:42:08Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1949000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the policy says feedback is deleted 90 days after review, or with the account. The stored row is; the message posted to the owner channel is not.

What: store the id of the posted message with the feedback (a migration) and delete that message in the 90-day sweep and in account deletion. Messages posted before this change have no stored id: say what happens to them.

Acceptance: tests show the posted message is deleted on both paths, and a failed delete is logged and does not block the account deletion.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

- **2026-12-29 — Pre-existing posts ruled (settled via Deck relay of Lila's 16:50 EST AUQ in session `cf587580`):**
  - Lila picked `"Clean them up once (Recommended)"` — Option 2: one-time cleanup matching `feedback:<id>` embed footer (delete orphaned posts whose stored row is gone, save message ID for live rows), **showing the dry-run count to Lila before anything is deleted**.
  - This supersedes the earlier conflicting "leave them" answer recorded in this window.
