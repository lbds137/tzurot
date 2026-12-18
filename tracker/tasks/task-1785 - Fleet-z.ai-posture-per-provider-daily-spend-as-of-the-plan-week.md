---
id: TASK-1785
title: 'Fleet z.ai posture: per-provider daily spend as % of the plan week'
status: To Do
assignee: []
created_date: '2026-12-18T14:11:10Z'
updated_date: '2026-12-18T14:32:21Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1748000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila via Deck (2026-12-18): setting the fleet z.ai stop line needs the prod share of the z.ai plan week; today it took a hand-written one-off SQL probe (scripts/analysis, run once and deleted) because no ops surface answers it. doc-12 P1.2 shipped telemetry:inference (#2223) with per-provider/model token aggregates, but nothing shows DAILY spend per provider rendered as a % of the plan week — the week size lives in the lane meter, not the DB, and z.ai exposes only integer pct, no raw totals.
What: extend telemetry:inference (or a sibling ops command) with a daily by-provider token breakdown plus a --week-budget flag (or a meter fetch) that renders each provider share as % of the named plan week, prod-capable, no hand-written SQL. Links: doc-12 P1.2 (the shipped surface this extends); TASK-1040 (Done, the provider-recording half this builds on).
Acceptance: one command prints prod tokens/day by provider x model and each provider share as % of a plan week passed by flag or fetched from the lane meter.
<!-- SECTION:DESCRIPTION:END -->
