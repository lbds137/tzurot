---
id: TASK-1958
title: 'Eval: multi-sample candidate reactions vs single reply — tic and cliche rate'
status: To Do
assignee: []
created_date: '2026-12-25T18:03:42Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1916000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a Reddit report (r/SillyTavernAI, post 1ytdge9) claims having the model draft several different candidate reactions with code picking one at random makes replies less cliched and repetitive than a normal single reply. Weak evidence: one scene, judged by the author, not blind. Worth testing because removing tics from the prompt did nothing in TASK-1346 v3, and this works on the choice instead of the wording. Owner approved as low priority 2026-12-25.
What: a prompt:replay arm against the normal arm on the same turns, judged blind; count tic rate and distinct openings. Record added output tokens, cost and latency per reply — that decides whether it could ever ship. Code does the random pick, not the model. The live bot does not change.
Limits: synthetic or test chats only, so it can run on any lane; real chats would make it Claude-only.
Acceptance: pass bar decided and written down BEFORE running (pre-registered); blind judgment; results table carries tic rate, distinct openings, and per-reply tokens/cost/latency.
<!-- SECTION:DESCRIPTION:END -->
