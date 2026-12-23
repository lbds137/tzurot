---
id: TASK-1851
title: ElevenLabs clones a duplicate voice when the voice list call fails
status: Done
assignee: []
created_date: '2026-12-22T04:14:15Z'
updated_date: '2026-12-23T06:15:32Z'
labels:
  - area:voice
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1813000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ElevenLabsVoiceService.doEnsureCloned catches a failed voice list, logs "Failed to list ElevenLabs voices, attempting clone" and clones anyway (services/ai-worker/src/services/voice/ElevenLabsVoiceService.ts, step 1 of doEnsureCloned). If the account already holds the voice, the user gets a second copy in their own account and loses a voice slot. Found by reading the code while building TASK-1799; not observed at runtime.

What: match MistralTtsProvider, which retries the list, then refuses to clone with a typed list-unavailable error so the fallback voice is used.

Acceptance: a failing-first test shows a list failure makes no clone request and no eviction, the dispatcher falls back to the self-hosted voice, and a successful empty list still clones.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR 3032. Its four review lows ride TASK-1854.
<!-- SECTION:NOTES:END -->
