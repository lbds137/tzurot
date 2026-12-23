---
id: TASK-1898
title: >-
  Detect GLM 5.x as a reasoning model, so max tokens scale with the thinking
  level
status: To Do
assignee: []
created_date: '2026-12-23T06:40:34Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1858000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: The two old cards are the same defect. Keep TASK-1731's test ids, its idea of one shared shape for the name rules, and its note that resolvesAsReasoningModel masks the miss. Carries L003.1.

What:

- [ ] TASK-1189: Reasoning-model detection misses GLM-5.x, so maxTokens is not scaled by the thinking level
  Acceptance: detectReasoningModelType returns GlmThinking for glm-5.3-flash / z-ai/glm-5.3-flash and ClaudeExtendedThinking for claude-haiku-5.5 / claude-sonnet-5.5, tested.
- [ ] TASK-1731: GLM_THINKING name regex matches glm-4.x only, so GLM 5 ids read as non-reasoning by name
  Acceptance: isReasoningModel returns true for GLM 5 ids; test red on the old regex.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
