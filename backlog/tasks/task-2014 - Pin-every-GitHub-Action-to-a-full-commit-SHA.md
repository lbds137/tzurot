---
id: TASK-2014
title: Pin every GitHub Action to a full commit SHA
status: Done
assignee: []
created_date: '2026-12-28T13:21:02Z'
updated_date: '2026-12-28T23:56:27Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1972000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the fleet repo standard wants actions pinned to a 40-character SHA, so a moved tag cannot change what CI runs (Deck Platform TASK-1206, 2026-12-28). Most uses: lines in .github/workflows/ci.yml and weekly-audit.yml still name a tag.

What: replace each tag with the SHA it resolves to and keep the version in a trailing comment, so Dependabot still updates both. List the lines with: git grep -nE "uses: +[^ ]+@" -- .github, minus those already on a SHA. ci.yml and weekly-audit.yml ride a normal develop PR; claude.yml and claude-code-review.yml, if any line there is unpinned, need a PR cut from main.

Acceptance: that listing shows no line without a 40-character SHA, CI is green, and Deck Platform is told once the pins are on main. The GitHub setting that enforces pins stays off until then; turning it on is the owner decision.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3175 (134097eba, all 45 uses: lines across .github/ now pinned to 40-char commit SHAs; 7 in claude workflows were already pinned). Notify Deck Platform once pins reach main on next release.
<!-- SECTION:NOTES:END -->
