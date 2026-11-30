---
id: TASK-1611
title: >-
  Weekly audit prints open Dependabot advisory detail into the public Actions
  log
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-11-30T00:15:00Z'
updated_date: '2026-11-30T16:16:00Z'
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

## Comments

<!-- COMMENTS:BEGIN -->
author: tzurot-b
created: 2026-11-30T16:16:00Z

---

11-30: confirmed. 8 retained weekly-audit runs (09-13 to 11-14) printed advisory detail; all those alerts are closed (0 open on 11-30). Lila approved deleting their logs (AUQ 11-30); logs deleted via the Actions API, each now 404 (positive control: an untouched run returns 200). Code fix: runHealth withholds detail when GITHUB_ACTIONS/CI is set; the count bullet stays.

---
<!-- COMMENTS:END -->
