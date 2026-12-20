---
id: TASK-1652
title: 'security:advisories: label alerts fixed on develop but pending release'
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-04T00:25:07Z'
updated_date: '2026-12-20T07:41:31Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1629000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2881 review finding 3 (claude-review, 12-04). security:advisories reads the Dependabot alerts API, which tracks the default branch main — so between a fix merging to develop and the release landing on main, the release security preflight shows a false CRITICAL on a tree that is fixed. Live cost measured 12-02→12-04: cross-spawn alert 207 stayed CRITICAL after 2861 fixed develop, and the misread produced one wrong-diagnosis probe PR (2881, closed). Related: TASK-1409 works the same file, a different misclassification shape (direct+transitive on a stale lockfile).
What: cross-check each open alert against the develop lockfile resolution; when the vulnerable range is absent from the develop tree, report the advisory as fixed-on-develop-pending-release instead of open-CRITICAL, with the release named when derivable.
Acceptance: with a fix on develop not yet on main, security:advisories shows the pending-release state for that alert only; the state disappears once the alert closes on main.
<!-- SECTION:DESCRIPTION:END -->
