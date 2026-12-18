---
id: TASK-1786
title: prompt:replay judge spawns claude with the inherited remapped env
status: To Do
assignee: []
created_date: '2026-12-18T14:11:54Z'
updated_date: '2026-12-18T14:32:24Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1749000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: judge.ts execJudgeFn passes no env option, so the headless judge child inherits the caller env verbatim. On a remapped session (ANTHROPIC_BASE_URL and per-tier model defaults pointing at z.ai — the standard routing on this machine) the judge bills the z.ai plan as a GLM model despite --model opus, silently violating the judge lane rule. Verified live 2026-12-18: the driver session env carries the full ANTHROPIC_* remap; the acceptance judge smoke needed a shell-level env -u strip of 10 vars to reach Anthropic.
Fix shape: execJudgeFn builds childEnv by dropping every ANTHROPIC_* var (one Object.fromEntries filter, about 4 lines) and passes env to execFileSync; add a test asserting the built child env carries no ANTHROPIC_BASE_URL. Engineering-only, no contract change.
Priority earns medium: wrong-lane spend risk demonstrated live, not hypothesized; the workaround (shell env strip) is documented in the slice 1 PR body.
<!-- SECTION:DESCRIPTION:END -->
