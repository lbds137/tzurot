---
id: TASK-1818
title: Cache and route extended-context voice transcripts consistently
status: To Do
assignee: []
created_date: '2026-12-20T18:34:20Z'
labels:
  - area:ai-worker
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1781000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Extended-context voice resolution needs persistent caching with a bounded TTL and consistent self-hosted routing for ambient channel voice messages.

What: store transcripts generated during extended-context resolution with a bounded TTL so each voice message is transcribed once, and route non-author extended-context voice messages exclusively through the self-hosted voice service.

Acceptance: unit tests verify cache write on extended-context transcription, cache hit reuse on subsequent turns, and self-hosted routing for non-author audio.
<!-- SECTION:DESCRIPTION:END -->
