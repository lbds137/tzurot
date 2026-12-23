---
id: TASK-1906
title: >-
  Test pairing each prompt ban with what to do instead, and a short style
  reminder near the end
status: To Do
assignee: []
created_date: '2026-12-23T15:10:53Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1865000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila shared the Freaky Frankenstein SillyTavern preset archive on 2026-12-23 as possibly relevant. Its prompt-writing guide makes three claims that apply to our fixed constraints (services/ai-worker/src/services/prompt/HardcodedConstraints.ts). The author gives no measurements, so these are ideas to test, not known improvements.

What to compare, each on its own:
- Bans paired with the wanted behaviour. A bare "never do X" may put X in the model's head. Our rule against parroting already carries its replacement; several others are bare bans.
- A two or three line style reminder near the end of the prompt, added to the existing rules at the top. Those stay where they are, because the front of the prompt is kept byte-stable for caching.
- A rule against reusing sensory details from the last three turns.

Not taken: rewriting prompts as key:value shorthand (small saving beside history and memory), the forced reasoning checklist (cost and delay on every reply), and the jailbreak parts.

Acceptance: a side-by-side set of replies per change, on the models most used in production, judged by Lila before anything ships. Each change ships or is ruled out with that result recorded here.

Constraint: an earlier owner ruling says the constraint list changes only narrowly.
<!-- SECTION:DESCRIPTION:END -->
