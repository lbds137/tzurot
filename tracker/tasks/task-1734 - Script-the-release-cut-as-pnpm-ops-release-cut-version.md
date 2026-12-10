---
id: TASK-1734
title: Script the release cut as pnpm ops release:cut <version>
status: To Do
assignee: []
created_date: '2026-12-10T01:31:48Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1704000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the 12-09 Haiku release run hand-built the cut and drifted from the skill (Deck finding a, session reader + spot-check).

What: a release:cut command that bumps and commits on develop via the version-only exception, runs the cloud stamp, and prints the next step. Fix tzurot-git-workflow SKILL.md Step 1 (Version Bump): no bump branch or bump PR; the release PR is develop to main; board files go through tracker:commit.

Acceptance: one command takes develop from unbumped to a stamped bump commit; Step 1 prose matches it.
<!-- SECTION:DESCRIPTION:END -->
