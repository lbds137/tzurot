---
id: TASK-1729
title: >-
  security:advisories reports a tzurot-legacy manifest alert as transitive and
  prescribes an override
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-09T17:34:44Z'
updated_date: '2026-12-20T03:10:21Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1700000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot alert #211 (glob GHSA-c6wh-w8c3-cv3g) has manifest_path tzurot-legacy/package.json and relationship direct, but packages/tooling/src/audits/advisories.ts puts tzurot-legacy in EXCLUDED_DIRS, so the package never enters the direct set and the tool prints "(transitive) Manual override needed". A pnpm override cannot reach that manifest (no lockfile, not a workspace member), so the printed remedy is wrong; TASK-1666 was filed from that output with the wrong fix shape.
What: read .dependency.manifest_path from the alert; when it sits under an excluded/unlocked manifest, classify it as its own bucket (e.g. legacy-manifest) with the remedy "edit that manifest range" instead of the override line. Test with a fixture alert carrying that manifest_path.
Acceptance: an alert whose manifest_path is tzurot-legacy/package.json is not reported as transitive and its remedy names the manifest.
<!-- SECTION:DESCRIPTION:END -->
