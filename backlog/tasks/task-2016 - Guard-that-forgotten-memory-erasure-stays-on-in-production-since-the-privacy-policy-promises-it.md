---
id: TASK-2016
title: >-
  Guard that forgotten-memory erasure stays on in production, since the privacy
  policy promises it
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-28T15:33:44Z'
updated_date: '2026-12-29T06:08:47Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1974000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the privacy policy and the export note say a forgotten memory is erased about 30 days after it was forgotten, with no condition. The erase runs only when FORGOTTEN_MEMORY_ERASE_ENABLED is the exact string true, and it defaults to false (packages/common-types/src/config/config.ts, grep the name). planning/now.md records it on in production since 2026-12-27 01:05 UTC, so the text holds today, but if the variable is lost the policy becomes false and nothing reports it (PR 3168 review, round 2).

What: make a production process that starts with the flag off say so where the owner sees it, or fail a deploy check. Do not simply flip the default to true: dev must stay off, because memories is synced and an erase in dev reaches production at the next sync.

Acceptance: with the flag unset in production, a visible alert or a failing check names it; dev with the flag unset stays quiet; a test covers both.
<!-- SECTION:DESCRIPTION:END -->
