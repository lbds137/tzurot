---
id: TASK-1627
title: Override transitive cross-spawn to >=7.1.0 for GHSA-ghv9-86vm-4v8m
status: Done
assignee: []
created_date: '2026-12-02T02:21:40Z'
updated_date: '2026-12-02T09:50:49Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1612000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot flagged CRITICAL transitive cross-spawn GHSA-ghv9-86vm-4v8m (>=7.0.0 <7.1.0, patched >=7.1.0; Windows batch command injection) pulled by dev-tooling eslint. Transitive-only so Dependabot cannot auto-PR. What: add cross-spawn@>=7.0.0 <7.1.0: >=7.1.0 <8.0.0 to root package.json pnpm.overrides, run pnpm install, verify pnpm-lock.yaml resolves >=7.1.0, and ship in a small PR to develop before beta.256. Acceptance: pnpm audit reports no cross-spawn advisory, lint/tests green, Dependabot alert closes on main.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #2861 (merged to develop @ a17a51a1e): added scoped pnpm.overrides cross-spawn@>=7.0.0 <7.1.0 -> >=7.1.0 <8.0.0, lockfile resolved to cross-spawn@7.1.2 across all 5 transitive consumers, pnpm audit clear of GHSA-ghv9-86vm-4v8m. Dependabot alert #207 closes on main when beta.256 releases.
<!-- SECTION:NOTES:END -->
