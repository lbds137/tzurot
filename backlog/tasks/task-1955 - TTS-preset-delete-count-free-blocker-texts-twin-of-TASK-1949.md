---
id: TASK-1955
title: 'TTS preset delete: count-free blocker texts (twin of TASK-1949)'
status: To Do
assignee: []
created_date: '2026-12-25T09:29:28Z'
updated_date: '2026-12-25T09:32:50Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1913000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1949 made the LLM preset delete blockers count-free because the count includes other users (the TASK-1924 ruling: never how many or who). The TTS twin still interpolates counts into its blocker texts: services/api-gateway/src/services/TtsConfigService.ts:549,551, and the user route surfaces the blocker verbatim at services/api-gateway/src/routes/user/tts-config.ts:349.
What: make both TTS blocker texts count-free in the same shape LlmConfigService has after TASK-1949, update the JSDoc (the LLM mirror comment goes away there), and repin the service tests plus the user route tts-config tests with no-digit pins.
Acceptance: no count in either TTS blocker text, each pinned by a test.
<!-- SECTION:DESCRIPTION:END -->
