---
id: TASK-1993
title: >-
  Mistral voice errors: keep the status and the parsed message, not the whole
  response body
status: Done
assignee: []
created_date: '2026-12-27T20:34:11Z'
updated_date: '2026-12-29T21:31:53Z'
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

## Final Summary

Merged in PR #3191 (`76e45acc9`, 2026-12-29). Narrowed Mistral TTS and STT HTTP error formatting via `services/ai-worker/src/services/voice/mistralErrorFormatting.ts` to keep status plus capped parsed type/message, make `detail` non-enumerable, and log keys only for wrong response shapes. Verified with 81/81 voice tests and 38/38 `pnpm quality` checks; 6 low review findings carried to `docs/local/next-pr-lows.md`.
