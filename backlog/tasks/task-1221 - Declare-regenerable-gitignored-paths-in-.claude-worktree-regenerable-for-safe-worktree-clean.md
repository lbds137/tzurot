---
id: TASK-1221
title: >-
  Declare regenerable gitignored paths in .claude/worktree-regenerable for
  safe-worktree-clean
status: Done
assignee: []
created_date: '2026-10-12T04:58:00Z'
updated_date: '2026-12-28T19:11:35Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1210000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: safe-worktree-clean HOLDs every agent worktree that has build output, because Tzurot declares no regenerable ignored paths. On 2026-10-12 one tree drew about 20 HOLD:ignored lines for packages/*/dist/, packages/common-types/src/generated/prisma/, tsconfig.tsbuildinfo and the .husky/_/ stubs, all rebuilt by pnpm install and the package builds. The tool reads a committed .claude/worktree-regenerable from its base (origin/main today), one glob per line.

What: add .claude/worktree-regenerable listing those paths (globs such as packages/*/dist/*, packages/common-types/src/generated/prisma/*, */tsconfig.tsbuildinfo, .husky/_/*), checked against a real agent worktree's ignored set. It takes effect once it reaches main (next release), or sooner if the seyag base becomes configurable (lbds137/seyag#75).

Acceptance: safe-worktree-clean on a built agent worktree prints no HOLD:ignored line for build output.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3172 (b1c9c91b8). Verified safe-worktree-clean strips trailing slashes in add_glob/regen_verdict and matches bare directory globs (e.g. packages/*/dist, .husky/_) directly against collapsed git-status ignored entries; verified 26 valid globs against live ignored paths with 0 sensitive matches (review low 1 addressed).
<!-- SECTION:NOTES:END -->
