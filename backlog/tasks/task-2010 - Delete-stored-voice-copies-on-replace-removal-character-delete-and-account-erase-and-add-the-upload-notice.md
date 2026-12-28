---
id: TASK-2010
title: >-
  Delete stored voice copies on replace, removal, character delete and account
  erase, and add the upload notice
status: To Do
assignee: []
created_date: '2026-12-28T10:23:20Z'
labels:
  - area:api-gateway
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1968000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1823 stops an old voice copy from being used, but copies stay on the voice engine and in provider accounts.

What: (1) a delete endpoint in services/voice-engine/server.py that removes one voice key or every key of a slug, from memory and from the voices directory (the Dockerfile prepares it for a volume mount, so files can outlive a redeploy); (2) call it after a sample is replaced or removed, and when a character is deleted, as a background job and never inside the save request, because the engine cold-starts in about a minute; tolerate an engine that lacks the endpoint; (3) account erase deletes the bot-made voices at ElevenLabs and Mistral: read the keys before the transaction, delete after it commits (a retention erase can roll back), and keep the result out of offDbOk because the retry sweep has no key left; reuse the calls in services/api-gateway/src/routes/user/voices.ts; (4) a line in the /character voice set reply saying to upload only a voice you have the right to use, wording approved by the owner first.

Acceptance: tests show the engine file and memory entry gone after each of the four events, an erase deletes provider voices only after commit and still succeeds when a provider fails, and the approved wording is shown.
<!-- SECTION:DESCRIPTION:END -->
