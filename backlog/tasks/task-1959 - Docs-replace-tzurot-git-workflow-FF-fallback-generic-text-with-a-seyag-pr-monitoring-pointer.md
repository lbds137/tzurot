---
id: TASK-1959
title: >-
  Docs-replace tzurot-git-workflow FF-fallback generic text with a
  seyag:pr-monitoring pointer
status: To Do
assignee: []
created_date: '2026-12-25T19:25:12Z'
labels:
  - area:skills
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1917000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 12-25 — the release-PR FF fallback is GitHub-generic, not Tzurot-specific, and it already shipped in Seyag (TASK-508 Done, PR 888, in the seyag:pr-monitoring skill). The copy in tzurot-git-workflow duplicates it.

What: read the seyag:pr-monitoring FF-fallback section first; if anything of the local copy is missing there, add it to Seyag (or keep it local with the reason recorded). Then replace the generic part of .claude/skills/tzurot-git-workflow/SKILL.md section Fallback for large PRs with a pointer to seyag:pr-monitoring.

Keep locally: the pr-merge-review-check ack step; the release:finalize-becomes-a-no-op note; the stale-generated-client hint lives in 05-tooling stale-dist already.

Carry into the Seyag section (confirmed missing there on 12-25): the false-conflict proof — the web UI reports merge conflicts while gh pr view --json mergeable,mergeStateStatus still reads MERGEABLE/CLEAN; also note the stale-client TS2353 regen step before a re-push, or record why it stays local only.

Acceptance: the skill section names seyag:pr-monitoring as the procedure and keeps only the Tzurot-specific wrapper; no duplicated guardrail text remains; the Seyag-side gap is either closed or its local keep is reasoned in the PR.
<!-- SECTION:DESCRIPTION:END -->
