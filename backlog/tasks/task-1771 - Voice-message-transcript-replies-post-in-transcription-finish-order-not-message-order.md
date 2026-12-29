---
id: TASK-1771
title: >-
  Voice-message transcript replies post in transcription-finish order, not
  message order
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-15T17:27:36Z'
updated_date: '2026-12-29T03:36:17Z'
labels:
  - area:voice
  - size:M
  - state:ready
  - bug
dependencies: []
priority: medium
ordinal: 1735000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Reported by the owner 2026-12-15 (Discord screenshot, #general): two voice messages sent back to back by one user got their transcript replies in reverse order. The second message's transcript posted first, both at 12:25, via the self-hosted Parakeet TDT engine. Each reply quotes its own source message, so nothing is mislabelled, but the reading order is wrong. Likely cause (inferred, not traced): each voice message is transcribed as an independent job and posted on completion, so a shorter clip finishes first. Fix shape to evaluate: per-channel ordering, where a transcript waits to post until every earlier voice message in the same channel has posted or failed, with a timeout so one stuck job can't hold the rest.

Owner update (2026-12-28): especially happens with self-hosted Parakeet TDT after the voice service wakes up from serverless sleep (the service stays serverless to save hosting cost). What this suggests (unverified, trace first): the first clip hits the sleeping service and waits or is retried, while the second arrives once the service is awake and finishes first — so the bounded wait must exceed a cold start plus one retry (check real cold-start times/limits and TASK-191). Trace first with a failing test; inspect `services/bot-client/src/services/ResponseOrderingService.ts`, `sendTranscriptChunks` in `VoiceTranscriptionService.ts`, and `VoiceMessageProcessor`. Hold back posting only (never transcribing), cover failed/timed-out clips and DMs, add a test where clip 1 retries after a cold start while clip 2 succeeds at once, state max reply delay in the PR, and add no new user-visible text without Lila's yes.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Two voice messages sent back to back in one channel post their transcripts in send order, even when the second finishes transcribing first
- [ ] #2 A failed or slow transcription can't block later ones forever (bounded wait)
- [ ] #3 A test covers the out-of-order completion case
<!-- AC:END -->
