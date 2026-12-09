---
id: TASK-1711
title: >-
  Verify OpenRouter bills nothing for a refused 402 and pin usage on retried
  turns
status: To Do
assignee: []
created_date: '2026-12-09T00:29:49Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1683000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2895 mode contract GAP. The claim that a 402 refusal spends no tokens is unverified against OpenRouter billing, and no test pins the usage row on a retried turn.
What: probe OpenRouter generation stats for a 402, then add a test that only the retry response feeds the usage row.
Acceptance: probe result recorded; test pins usage.
<!-- SECTION:DESCRIPTION:END -->
