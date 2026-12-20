---
id: TASK-1819
title: Add per-server voice auto-transcription toggle and privacy policy note
status: To Do
assignee: []
created_date: '2026-12-20T18:36:26Z'
labels:
  - area:bot-client
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1782000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Voice auto-transcription currently has only a bot-wide admin toggle and no server-level opt-out, and the privacy policy does not state that channel voice messages are transcribed.

What: keep auto-transcription enabled by default, add a guild-level setting allowing server admins to disable it per server, and add a privacy policy sentence describing channel voice transcription (confirm wording before merge).

Acceptance: config cascade, command/UI toggle, VoiceMessageProcessor gating, and privacy policy updated with tests.
<!-- SECTION:DESCRIPTION:END -->
