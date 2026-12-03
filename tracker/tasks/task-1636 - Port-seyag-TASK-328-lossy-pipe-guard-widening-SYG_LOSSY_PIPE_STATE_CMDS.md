---
id: TASK-1636
title: Port seyag TASK-328 lossy-pipe-guard widening (SYG_LOSSY_PIPE_STATE_CMDS)
status: To Do
assignee: []
created_date: '2026-12-03T07:38:19Z'
updated_date: '2026-12-03T07:41:28Z'
labels:
  - area:hooks
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1617000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: seyag 0.3.265 (da085a35) landed TASK-328 - rule 1 of lossy-pipe-guard widens to project-listed state-changing non-git commands via SYG_LOSSY_PIPE_STATE_CMDS. The Tzurot port of .claude/hooks/lossy-pipe-guard.sh needs the same widening (parity with the seyag plugin body, per the task acceptance note).
What: opt-in whitespace-separated token list (spaces/tabs/newlines only as separators - python re.split must match the bash read -a split; any other separator char makes a dead token). A listed word piped through ANY filter blocks, with its own block:state banner + verdict line. Token matching regex: (?<![-\w])re.escape(tok)(?![-\w]) under (?i), matched anywhere in the stage, span scan entry included. Unset/empty env must stay byte-identical to current behavior.
Acceptance: port matches the seyag 19b6a58b diff (hook + probe, 228-row probe incl. both-direction and banner rc pins); guard:hook-probes green with the widened probe; unset SYG_LOSSY_PIPE_STATE_CMDS behavior byte-identical to the current hook; PR to develop (hooks are review-gated).
Ref: seyag commit 19b6a58b (diff), seyag task-328 Final Summary, seyag 0.3.265 release notes.
<!-- SECTION:DESCRIPTION:END -->
