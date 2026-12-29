---
id: TASK-1993
title: >-
  Mistral voice errors: keep the status and the parsed message, not the whole
  response body
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T20:34:11Z'
updated_date: '2026-12-29T20:40:23Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1951000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: MistralTtsClient and MistralSttClient put the provider's raw response body into the error message and an enumerable field, so it reaches logs and job results. The guardrail error in the same client was already narrowed; ElevenLabsClient keeps only the parsed detail.

What: keep the status plus the parsed type and message, capped, and make any detail field non-enumerable. For a wrong response shape log the keys, not the body. Related: TASK-1983.

Acceptance: a test builds each error from a body holding a marker text, serialises it the way the logger does, and does not find the marker.
<!-- SECTION:DESCRIPTION:END -->
