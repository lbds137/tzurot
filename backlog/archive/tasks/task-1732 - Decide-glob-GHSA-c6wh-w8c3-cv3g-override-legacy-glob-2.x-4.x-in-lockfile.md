---
id: TASK-1732
title: Decide glob GHSA-c6wh-w8c3-cv3g override (legacy glob 2.x-4.x in lockfile)
status: To Do
assignee: []
created_date: '2026-12-09T18:26:55Z'
priority: medium
labels:
  - area:deps
  - size:M
  - state:owner
dependencies: []
ordinal: 1703000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Obsolete: the premise was wrong. The task said the develop lockfile carries legacy glob 2.1.1, 3.3.3 and 4.0.3. It does not. `git grep -nE "^  '?glob@" origin/develop -- pnpm-lock.yaml` returns nothing. Those three versions are `is-extglob@2.1.1`, `fast-glob@3.3.3` and `is-glob@4.0.3`, which are different packages. The advisory tool's substring match produced the false lead (its mislabel is TASK-1729).
The real glob work is TASK-1666 (shipped in #2903: tzurot-legacy glob ^14.0.6). Its acceptance covers the remaining step: Dependabot alerts #210/#211 close once beta.257 reaches main. Verify that there, not here.
Found in review of the beta.257 bump PR (#2904).
<!-- SECTION:DESCRIPTION:END -->
