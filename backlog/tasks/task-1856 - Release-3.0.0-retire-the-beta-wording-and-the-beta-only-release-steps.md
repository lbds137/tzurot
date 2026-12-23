---
id: TASK-1856
title: 'Release 3.0.0: retire the beta wording and the beta-only release steps'
status: Done
assignee: []
created_date: '2026-12-22T13:22:25Z'
updated_date: '2026-12-22T18:29:22Z'
labels:
  - area:release
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1817000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila picked 3.0.0, not beta.263, as the next release number (2026-12-22 08:18 EST, asked in the Mazalot session). That settles the number only; the cut itself still needs her explicit yes on the release PR.

What:
1. Public wording, wrong once 3.0.0 ships: README.md status line ("Public beta — BYOK ... enabled") and the hero note in services/website/src/pages/index.astro ("Public beta · bring your own key or use the free tier · 18+"). The replacement text is user-visible: show Lila before it merges.
2. .claude/skills/tzurot-git-workflow/SKILL.md: the previous-tag lookup globs "v3.0.0-beta.*", which would keep returning the last beta after 3.0.0 ships; also the bump, title and publish examples. .claude/skills/tzurot-docs/SKILL.md: the version template lines. Rules and skills go through a PR.
3. At the cut: publish.ts skips demoting the previous release for a plain X.Y.Z version; sweepPrereleaseFlags in finalize.ts then flips older betas once 3.0.0 is latest (code reading, not run). Check the beta.262 prerelease flag after finalize.

Version scheme from 3.0.0 on: the seyag:versioning skill, section Version scheme.

Acceptance: items 1 and 2 are on develop before the 3.0.0 cut; after finalize, gh release list shows v3.0.0 as latest and v3.0.0-beta.262 as prerelease.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in 3.0.0 (2026-12-22). Items 1 and 2 landed in PR 3022. After release:publish and a hand demote, gh release list reads v3.0.0 latest, v3.0.0-beta.262 prerelease; release:finalize had nothing to do because main was fast-forwarded to develop.
<!-- SECTION:NOTES:END -->
