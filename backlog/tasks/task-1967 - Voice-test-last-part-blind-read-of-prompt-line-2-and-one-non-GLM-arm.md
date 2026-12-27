---
id: TASK-1967
title: 'Voice test, last part: blind read of prompt line 2 and one non-GLM arm'
status: To Do
assignee: []
created_date: '2026-12-27T05:01:42Z'
labels:
  - area:tooling
  - size:M
  - state:dependent
dependencies: []
priority: high
ordinal: 1925000
blocked_on:
  - event:"the Characters session runs the blind read"
  - owner:"a yes on the price of the non-GLM arm, once estimated"
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the remainder of TASK-1848. Its arms A, C and D ran on glm-5.4 and are scored by word pattern (numbers in that card). Prompt line 2 cut hits from 11.5% to 5.2% without context (exact p = 0.047) and showed no effect with full context, so nobody should recommend it before a blind voice read. Arm E (a non-GLM model) has not run.

What:
- Blind read: the packet is ready (reports/prompt-replay/t1848-blind/packet.md). The Characters session reads it; score its answers with key.json. The normal arm holds real chats: Claude only.
- Arm E: write a client for one non-GLM model (packages/tooling/src/prompt/prompt-replay/client.ts is z.ai only), estimate the price, and ask Lila before the paid run.
- Arms B and F stay skipped: they need a dev-bot route that does not exist.

Before switching the recap on for everyone (PR 3041 review, carried from TASK-1848): run pnpm ops digest:candidates --env prod with the switch counted as on, and EXPLAIN the candidate query on prod (each a prod read, so it needs a yes from Lila). At most 10 recaps per run, one run every 10 minutes: past about 120 active user-and-character pairs each recap refreshes more slowly than the 2 h design. Decide then on the interval or the cap.

Acceptance: the blind-read scores and the arm E outputs (or a recorded no from Lila on its price) are written here, with a recommendation on prompt line 2; no live setting or system_prompts row touched.
<!-- SECTION:DESCRIPTION:END -->
