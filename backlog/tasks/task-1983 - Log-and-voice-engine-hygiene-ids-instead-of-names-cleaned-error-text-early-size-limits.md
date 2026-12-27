---
id: TASK-1983
title: >-
  Log and voice-engine hygiene: ids instead of names, cleaned error text, early
  size limits
status: To Do
assignee: []
created_date: '2026-12-27T16:48:42Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1941000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: small consistency items from a read of the code.

What: log an author id in LinkExtractor; run provider error text through sanitizeLogMessage in recordError; check upload size before reading the whole body in the voice engine; give failed reply jobs in Redis an age limit (see TASK-1919).

Review low from PR #3139, optional: a non-200, short-segment case in the `createRequestLogger export download token` test.

Acceptance: a test per item.
<!-- SECTION:DESCRIPTION:END -->
