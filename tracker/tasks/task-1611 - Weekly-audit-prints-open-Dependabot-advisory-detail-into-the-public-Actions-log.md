---
id: TASK-1611
title: >-
  Weekly audit prints open Dependabot advisory detail into the public Actions
  log
status: To Do
assignee: []
created_date: '2026-11-30T00:15:00Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1600000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: with WEEKLY_AUDIT_GH_TOKEN set, runHealth prints formatAdvisoriesReport detail (package, GHSA, severity) to stdout in the weekly-audit workflow, and this repo is public, so the run log (and, after TASK-1609, the report artifact) exposes which unpatched vulnerable dependencies exist. Dependabot alerts themselves are maintainer-only. Not verified: that the PAT read succeeds in CI today (the count bullet may read unavailable).

What: confirm from the last scheduled run log whether advisory detail printed; if so, keep only the count in CI output and route the detail to the Deck Hub page (TASK-1609 / deck-platform TASK-463) or a private channel.

Acceptance: no advisory package/GHSA detail appears in a public weekly-audit log or artifact.
<!-- SECTION:DESCRIPTION:END -->
