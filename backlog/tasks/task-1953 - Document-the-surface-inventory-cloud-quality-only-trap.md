---
id: TASK-1953
title: Document the surface:inventory cloud-quality-only trap
status: Ruled Out
assignee: []
created_date: '2026-12-25T05:40:44Z'
updated_date: '2026-12-28T08:40:45Z'
labels:
  - area:docs
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1911000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the discord-surface pair was missed on PR 3090 until the cloud quality tier ran - surface:inventory --check does not run in local gates, so a NEW discord.js module or usage passes every local gate and trips cloud CI only (found 2026-12-25 on PR 3090; the pair had to be regenerated on the merged tree after a conflict rebase). What: name the trap in OPS_CLI_REFERENCE.md surface:inventory rows (and the conformance pair docs if they carry usage notes): when a PR adds or moves discord.js usage, run surface:inventory --write in-PR and positive-control --check on develop first, because the local gate stays green either way.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Obsolete: core premise (surface:inventory --check does not run in local gates) is false today. Both .husky/pre-push:483-494 (20870c1e9, TASK-1194) and package.json:40 quality script (c0c626efc) run surface:inventory --check, and docs already cover it (tzurot-orchestration SKILL.md:531, OPS_CLI_REFERENCE.md:461).
<!-- SECTION:NOTES:END -->
