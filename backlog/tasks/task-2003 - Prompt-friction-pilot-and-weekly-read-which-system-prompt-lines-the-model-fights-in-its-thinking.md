---
id: TASK-2003
title: >-
  Prompt-friction pilot and weekly read: which system-prompt lines the model
  fights in its thinking
status: To Do
assignee: []
created_date: '2026-12-28T04:34:11Z'
updated_date: '2026-12-28T13:19:46Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1961000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a model can argue with, misread or work around parts of the system prompt in its thinking while the reply looks fine. Nothing measures that today, so prompt edits rest on impressions. This is Phases 1 to 3 of doc-85, plus a small regular run.

What:
1. Pilot on a saved owner-only sample from dev (prompt:replay save). For each turn, a Claude judge records rules argued with, contradictions, checklists, misread or ignored rules, format planning, and thinking length against reply length. Each finding names the prompt line and its source: shared prompt, character card, memories or other context. Turns with no struggle are counted too.
2. Replay a fixed number of the same turns on GLM 5.3 Flash over the z.ai plan, spread over characters. Logged GLM 5.4 thinking is the comparison. Needs a code change first: prompt:replay run keeps only the length of the thinking (reasoningChars, packages/tooling/src/prompt/prompt-replay/client.ts:112), not its text.
3. Weekly read of new owner turns from dev, no replay.

Bounds: owner turns only, read from dev, Claude judges only. Samples, findings and reports stay in gitignored folders.

Acceptance: a private report ranks prompt lines by how often they cause friction, with the no-struggle count beside it and proposed wording for the worst ones. Any prompt change goes through the usual replay test and an owner look at before and after. The weekly run is one documented command sequence.

Related: TASK-949, TASK-1346, TASK-1739, TASK-1967.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: owner-ruling
created: 2026-12-28T13:19:46Z

---

Owner ruling 2026-12-28 on reply length: a short message gets one to three sentences back, unless the moment is heavy or the user asks for more. The prompt change still goes through the replay test and a before and after look.

---
<!-- COMMENTS:END -->
