---
id: TASK-1962
title: >-
  Remove deprecated /memory fresh, /memory incognito enable/disable/status, and
  summon incognito option
status: Deferred
assignee: []
created_date: '2026-12-26T21:18:54Z'
labels:
  - area:bot-client
  - size:M
dependencies: []
priority: medium
ordinal: 1920000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1839 shipped /memory mode set|status and the as=stranger summon option (PR #3089, PR #3080, PR #3112) while keeping the older /memory fresh and /memory incognito enable/disable/status commands and the legacy incognito summon option for one transition release.

What: remove the deprecated /memory fresh command group, /memory incognito enable/disable/status subcommands (keeping or relocating /memory incognito forget with owner-approved policy wording), and the legacy incognito fallback in readSummonIncognito; refresh command-manifest.json and fold carried lows from PR #3080 (2)(4), PR #3089 (A)-(C)(2)(3)(7), and PR #3112 (1)(2) where wording is approved.

Acceptance: deprecated command routes and summon fallback removed, command-manifest.json regenerated, docs/commands.md and docs/legal/PRIVACY_POLICY.md aligned, tests and quality green.

Also take (PR 3114 review, bot-client): a `toContain` assertion for the "Read other channels" help text sentence "This controls recent messages only", and a comment beside the export sentence about other people's messages naming the exporter code it describes.

Deferred trigger: after:2027-01-15 — promote once the release carrying TASK-1839 (3.4.0) has been live for one release cycle (event: one release after 3.4.0 ships).
<!-- SECTION:DESCRIPTION:END -->
