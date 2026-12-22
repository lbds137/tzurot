---
id: TASK-1854
title: Say when a voice lookup misses and the self-hosted voice is used
status: To Do
assignee: []
created_date: '2026-12-22T04:55:07Z'
labels:
  - area:voice
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1815000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since PR 3016 the bot operator can regenerate the voice of another user's reply on the operator's own audio keys. When that account has no copy of the character voice, the reply comes back in the self-hosted voice and nothing says why. The miss is also logged as a warning, although it is an expected result in this mode.

What: throw a typed error from findExistingVoice in both providers on a miss, log it at info, and return a notice for it from buildAttemptNotice (services/ai-worker/src/services/voice/TtsDispatcher.ts:390). The notice text goes to the owner before merge.

Acceptance: a miss shows the notice once and logs no warning; a real provider failure still logs a warning; one test for each.
<!-- SECTION:DESCRIPTION:END -->
