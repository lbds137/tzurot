---
id: TASK-1897
title: >-
  tracker:commit: AD/RD entries, one porcelain parser, refusal names,
  attribution
status: To Do
assignee: []
created_date: '2026-12-23T06:40:16Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1857000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Two parsers sit side by side: parsePorcelainZEntries (tracker-commit.ts) and parsePorcelainZPaths (unit-closeout.ts).

What:

- [ ] TASK-1340: tracker:commit: AD/RD entries, shared porcelain parser, accurate refusal names
  Acceptance: a real-git AD case passes; unit-closeout.ts and tracker-commit.ts share one parser.
- [ ] TASK-1468: tracker:commit-built board commits get the default Claude attribution on non-Anthropic sessions
  Acceptance: a tracker:commit run from a GLM session produces a commit whose trailers name GLM-5.3-Flash (z.ai) via Claude Code, verified with git interpret-trailers.
  → Ships via TASK-2033 / PR #3210 (both generators; decided shape 2027-01-01: optional --trailer <line>, no default). Flip this box when the PR merges.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
