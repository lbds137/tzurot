---
id: TASK-1771
title: >-
  Voice-message transcript replies post in transcription-finish order, not
  message order
status: To Do
assignee: []
created_date: '2026-12-15T17:27:36Z'
updated_date: '2026-12-15T17:28:31Z'
labels:
  - area:voice
  - size:M
  - state:ready
  - bug
dependencies: []
priority: low
ordinal: 1735000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Reported by the owner 2026-12-15 (Discord screenshot, #general): two voice messages sent back to back by one user got their transcript replies in reverse order. The second message's transcript posted first, both at 12:25, via the self-hosted Parakeet TDT engine. Each reply quotes its own source message, so nothing is mislabelled, but the reading order is wrong. Likely cause (inferred, not traced): each voice message is transcribed as an independent job and posted on completion, so a shorter clip finishes first. Fix shape to evaluate: per-channel ordering, where a transcript waits to post until every earlier voice message in the same channel has posted or failed, with a timeout so one stuck job can't hold the rest.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Two voice messages sent back to back in one channel post their transcripts in send order, even when the second finishes transcribing first
- [ ] #2 A failed or slow transcription can't block later ones forever (bounded wait)
- [ ] #3 A test covers the out-of-order completion case
<!-- AC:END -->
