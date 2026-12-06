---
id: TASK-1682
title: >-
  /inspect has no model-chain view: Requested shows the post-ladder model and
  the fallback steps live only in logs
status: To Do
assignee: []
created_date: '2026-12-06T09:51:11Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1655000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 2026-12-05: "isn't there a way to view the model chain in the inspect view? I can't find it". llmConfig.model is recorded after the ladder, so Requested reads openrouter/free; the steps (configured GLM 5.2 -> free default Gemma -> 429s -> floor) exist only in the logs. TASK-809 and TASK-817 cover only Requested/Served and footer wording; TASK-691 covers recording the served model.
What: record each attempted hop (slug sent, route, outcome/reason) in the diagnostic payload and render it as a chain in /inspect, with the configured model as Requested. Exact slugs per the never-shorten ruling.
Source: docs/local/deck-free-tier-findings-1205.md item 3.
Acceptance: /inspect for a laddered turn lists every hop in order; pinned by a test.
<!-- SECTION:DESCRIPTION:END -->
