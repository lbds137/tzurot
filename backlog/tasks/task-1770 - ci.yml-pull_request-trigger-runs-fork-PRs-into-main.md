---
id: TASK-1770
title: ci.yml pull_request trigger runs fork PRs into main
status: Done
assignee: []
created_date: '2026-12-14T16:03:51Z'
updated_date: '2026-12-28T10:25:30Z'
labels:
  - ci
  - security
  - size:S
  - state:ready
  - area:ci
dependencies: []
priority: medium
ordinal: 1734000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Since #2945 (TASK-1769), ci.yml triggers on `pull_request` into `main`, so a fork PR targeting main now runs `pnpm install` plus the full suite on Actions runners (read-only token, no secrets; GitHub's first-time-contributor approval default is the only gate, not verified for this repo). Before #2945 ci.yml was push-only and forks never ran it. Medium: a public repo exposing untrusted-code execution and runner cost is a security dimension. Options: gate the PR-run jobs on `github.event.pull_request.head.repo.full_name == github.repository`, or confirm and record the repo's fork-workflow approval setting. Source: #2945 review low 3.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3160 (code-executing jobs skip fork PRs; required docker-build-smoke-ok fails explicitly with zero checkout).
<!-- SECTION:NOTES:END -->
