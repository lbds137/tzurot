---
id: TASK-1623
title: Throttle voice regeneration after repeated edits of one voiced reply
status: To Do
assignee: []
created_date: '2026-12-01T01:08:00Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1608000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since PR #2856 (TASK-1585) every successful edit or reroll of a voiced reply enqueues a full TTS synthesis (up to 300s, billed to the author BYOK key, or the shared self-hosted voice-engine for keyless users). Nothing limits the rate: no rate-limit middleware on routes/user/*, and unlike generation nothing else throttles this path. Two quick edits can also leave the older clip attached (race documented in services/bot-client/src/utils/editResponse/ttsRegen.ts header).

What: debounce in bot-client per reply (latest edit wins, earlier pending regen cancelled), and/or a per-user cap at the route. A latest-wins debounce also closes the two-edit race. Also supersede an in-flight regen for the same message (cancel or remove the earlier job when a newer one is enqueued): each regen holds an ai-worker concurrency slot for up to 300s, competing with generation jobs (PR #2856 review round 7).

Acceptance: repeated edits of one voiced reply within the window produce one synthesis, for the final text; a test pins it. If a user-visible cap message is added, the wording is the owner call.
<!-- SECTION:DESCRIPTION:END -->
