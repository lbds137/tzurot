---
id: TASK-2001
title: >-
  Release gate: run real-model shared-words extraction eval before releasing
  TASK-1985
status: To Do
assignee: []
created_date: '2026-12-27T23:13:00Z'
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
- [ ] #1 Before/after real-model extraction eval runs on all 5 shared-words goldens via an allowed route (after z.ai weekly reset or approved provider)
- [ ] #2 Zero hallucinated-emotion facts on bare shared lyrics (shared-lyric-alone), zero third-party-author attribution facts (shared-quote-other-person, shared-forward), and zero facts extracted from excluded replies (shared-reply-excluded)
- [ ] #3 Eval results are recorded on this task or TASK-1985 before releasing TASK-1985 to prod
<!-- AC:END -->
