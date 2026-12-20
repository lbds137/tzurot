---
id: TASK-1757
title: >-
  Probe whether pnpm --filter <pkg> test -- <args> reaches vitest (05-tooling
  OOM fallback)
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-14T01:58:17Z'
updated_date: '2026-12-20T12:29:23Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1722000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: during TASK-780 a worker ran `pnpm --filter @tzurot/tooling test -- src/gh src/commands/gh` and the path args were ignored (the whole tooling suite ran). The package script is `vitest run` (packages/tooling/package.json:27). `.claude/rules/05-tooling.md:39` prescribes the post-OOM fallback `pnpm --filter @tzurot/$p test -- --maxWorkers=1`; if the same `--` handling drops flags, that fallback never caps workers and is not the lower-memory path it claims to be. Not runtime-confirmed either way.

What: one cheap probe on a small package with the CPU gate green (for example `pnpm --filter @tzurot/tooling test -- --version` vs `pnpm --filter @tzurot/tooling test --version`), then fix the 05-tooling command form and any spec/skill copies to the form that works.

Acceptance: the probe output is recorded in the fixing PR; 05-tooling.md names a verified form for both path args and --maxWorkers.
<!-- SECTION:DESCRIPTION:END -->
