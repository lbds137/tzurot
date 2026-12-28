---
id: TASK-2012
title: Remove the unused reference_audio upload from the voice engine speech endpoint
status: To Do
assignee: []
created_date: '2026-12-28T12:59:48Z'
labels:
  - area:voice
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1970000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: POST /v1/tts (services/voice-engine/server.py, text_to_speech) accepts an optional reference_audio file, and that path writes the voice cache without taking the voice lock that register and delete use, so a delete can race it. A grep for reference_audio on 2026-12-28 found no caller in ai-worker or api-gateway: registered voices replaced it. Found during TASK-2010.

What: grep for callers again, then remove the parameter, its temp-file handling and its tests. If a caller turns up, take the voice lock around the cache write instead.

Acceptance: the endpoint has no path that writes the voice cache without the lock, and the voice-engine suite passes.
<!-- SECTION:DESCRIPTION:END -->
