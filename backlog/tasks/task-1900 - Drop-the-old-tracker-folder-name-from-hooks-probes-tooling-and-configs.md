---
id: TASK-1900
title: Drop the old tracker/ folder name from hooks, probes, tooling and configs
status: Deferred
assignee: []
created_date: '2026-12-23T08:29:46Z'
labels:
  - area:tooling
  - size:M
dependencies: []
priority: low
ordinal: 1859000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Deferred on 12-28 (Lila). Trigger: the four held branches (fix/inspect-participant-bios, fix/scope-stored-references, fix/memory-persona-coverage, fix/memory-purge-persona-choice) are merged or dropped in every checkout. Re-check: after:2027-02-01.

Why: the card store moved from tracker/ to backlog/, and about 490 lines (hooks and probes, packages/tooling fixtures, .claude/settings.json, .github/workflows/ci.yml, .prettierignore, two rule files) still accept or sample the old name. It is needed only while an open branch still carries the old folder.

What: remove the old name from path patterns and sample data; keep CARD_STORE_DIRS_ANY_REF in packages/tooling/src/dev/boardPaths.ts, which reads old git refs on purpose.

Blocked by: the held branches cut before the move (fix/inspect-participant-bios, fix/scope-stored-references, fix/memory-persona-coverage, fix/memory-purge-persona-choice) being rebased, merged or dropped.

Acceptance: git grep for the old folder name returns only the any-ref constant and its tests, and every hook probe passes.

Carried from #3033.
<!-- SECTION:DESCRIPTION:END -->
