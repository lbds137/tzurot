---
id: TASK-1991
title: >-
  Feedback: remove the copy posted to the owner channel when the stored feedback
  is deleted
status: To Do
assignee: []
created_date: '2026-12-27T20:30:42Z'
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

- **2026-12-29 — Open discrepancy on pre-existing posts (awaiting confirmation from Lila):**
  - Direct `ask_question` in this session returned Option 1 ("leave pre-existing posts as-is; delete only rows with a stored message ID going forward").
  - Deck's 16:31 EST relay reported Option 2 ("one-time cleanup matching `feedback:<id>` embed footer — delete orphaned posts whose stored row is gone, save message ID for live rows, show dry-run count before deleting").
  - Deck is re-confirming with Lila (`16:32 EST`). Treat only the pre-existing-posts decision as open until confirmed.
