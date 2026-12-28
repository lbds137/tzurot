---
id: TASK-2001
title: >-
  Release gate: run real-model shared-words extraction eval before releasing
  TASK-1985
status: Done
assignee: []
created_date: '2026-12-27T23:13:00Z'
updated_date: '2026-12-28T00:45:35Z'
labels:
  - area:ai-worker
  - state:ready
  - size:S
dependencies: []
references:
  - https://github.com/lbds137/tzurot/pull/3146
  - services/ai-worker/src/services/eval/extraction-goldens.json
priority: high
ordinal: 1959000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Release gate for PR #3146 / TASK-1985 (Keep what you share). Deferred during PR #3146 because z.ai was past its weekly stop (resets Thursday) and the dev key pull was blocked locally (dev secret lookup denied; TZUROT_RAILWAY_API_TOKEN_DEV unset). Run the before/after real-model extraction eval against the 5 made-up shared-words goldens in services/ai-worker/src/services/eval/extraction-goldens.json (shared-lyric-with-comment, shared-lyric-alone, shared-quote-other-person, shared-forward, shared-reply-excluded) comparing baseline vs TASK-1985 prompt.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Before/after real-model extraction eval runs on all 5 shared-words goldens via an allowed route (after z.ai weekly reset or approved provider)
- [x] #2 Zero hallucinated-emotion facts on bare shared lyrics (shared-lyric-alone), zero third-party-author attribution facts (shared-quote-other-person, shared-forward), and zero facts extracted from excluded replies (shared-reply-excluded)
- [x] #3 Eval results are recorded on this task or TASK-1985 before releasing TASK-1985 to prod
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Run 2026-12-27 on z-ai/glm-5.3 through the z.ai coding plan, the model and route the dev environment is set to, with no known facts supplied. "Before" is the v3.5.2 code; it stored a forward as plain typed text, so its forward input was unwrapped. One answer per example and side, all schema-valid, read by eye; embedding scores were not computed.

- shared-lyric-with-comment: before 1 fact (nursing school); after 3 (nursing school, the lyric as shared by the user, the song still fits them).
- shared-lyric-alone: before 0; after 1 ("shared a quoted line reading ..."), no feeling credited to the user.
- shared-quote-other-person: before 1, after 1 (a coworker named Marcus); nothing about the move to Austin on either side.
- shared-forward: before 2, one of them wrong ("{user} is a member of a Saturday book club"); after 1 ("{user} forwarded a reminder ...").
- shared-reply-excluded: 0 before, 0 after; the replied-to text was not sent.

Limits: one sample each, so this shows the prompt working, not a rate. Answers were longer after the change (131 to 4,940 output tokens, against 137 to 1,412) and slower (2 to 48 s, against 2 to 13 s). One "after" request lost its connection at 60 s and was sent again; the way extraction handles that is a separate task.
<!-- SECTION:NOTES:END -->
