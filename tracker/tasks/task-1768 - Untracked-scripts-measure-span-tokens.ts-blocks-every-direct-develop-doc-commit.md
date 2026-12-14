---
id: TASK-1768
title: >-
  Untracked scripts/measure-span-tokens.ts blocks every direct develop doc
  commit
status: Done
assignee: []
created_date: '2026-12-14T08:03:05Z'
updated_date: '2026-12-14T13:39:36Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1732000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the main checkout carries an untracked scripts/measure-span-tokens.ts (a one-off measurement script, untracked since at least 12-04). develop-code-commit-guard correctly counts untracked code as dirty, so every board/doc commit on develop outside tracker:commit is blocked; sessions have parked the file in /tmp or scratch around a commit at least three times (12-04, the 12-1x handoff note, 12-14 b7275b4c2). Each park is a chance to lose the file.

Owner question: may the script move to docs/local/scripts/ (gitignored, kept on disk), or is its measurement done so it can go to deck-trash?

Recommendation: move it to docs/local/scripts/ — keeps the file, removes the trap, and any later run uses the new path.

Acceptance: git status on develop shows no untracked file under scripts/; a doc commit on develop needs no park.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner 12-14 (AskUserQuestion): move. Moved to docs/local/scripts/measure-span-tokens.ts (gitignored).
<!-- SECTION:NOTES:END -->
