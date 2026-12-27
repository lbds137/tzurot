---
id: TASK-1957
title: >-
  Ops: release:migration-preview — a dry-run-only release migration preview
  command
status: Done
assignee: []
created_date: '2026-12-25T17:55:48Z'
updated_date: '2026-12-27T15:13:44Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1915000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: previewing the release migration shares its command name with the apply path (release:premigrate --dry-run), so the read-only preview triggers the same operator permission prompt as a real apply (requested 2026-12-25, after the 3.3.0 premigrate dry run). The ask rule keys on the command prefix, so the new name must not start with release:premigrate.
What: new ops command release:migration-preview in packages/tooling that calls premigrate with dryRun hard-coded true. No --force, no --allow-*, no --env options; nothing reachable that can apply a migration. Test pins that it always passes dryRun true and that unknown flags cannot change that. Point the preview line in .claude/skills/tzurot-git-workflow/SKILL.md (around line 454) and every other release:premigrate --dry-run mention at the new command.
Acceptance: pnpm ops release:migration-preview previews without prompting the operator; applying still goes through release:premigrate and still prompts; test green; skill and doc mentions updated.
Lane: packages/tooling — either driver may take it. Not blocking 3.3.0.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3125 (86b5ec394). Added dry-run-only pnpm ops release:migration-preview; updated docs/skill/rule mentions. Unfixed R2 lows logged on TASK-1776.
<!-- SECTION:NOTES:END -->
