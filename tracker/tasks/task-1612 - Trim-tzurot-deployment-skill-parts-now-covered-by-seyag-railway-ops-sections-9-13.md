---
id: TASK-1612
title: >-
  Trim tzurot-deployment skill parts now covered by seyag railway-ops sections
  9-13
status: To Do
assignee: []
created_date: '2026-11-30T02:46:00Z'
labels:
  - area:skills
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1601000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: seyag 0.3.251 railway-ops sections 9-13 now carry the generic Railway procedure (branch-to-env auto-deploy, what a green dev deploy proves, migrate-before-merge additive vs destructive, quiesce gate, migrations from the deployed commit checkout, rollback, post-deploy health curl, historical log sweeps, self-serving runtime facts, cross-service traces, railway run secret handling, end-to-end dev exercise, hosting cost line, pool max budget). Duplicated copies drift.

What: drop those generic parts from .claude/skills/tzurot-deployment and any Railway rule text, pointing at seyag:railway-ops instead. KEEP project-specific parts: release-PR flow, ops CLI verbs, maintenance-flag mechanics (Redis, 503 shape), dual-accept secret staging, service-named troubleshooting rows, ORM/DB rules.

Acceptance: each dropped passage has a railway-ops section that covers it (cite the section in the PR body); lines:check budget drops; no project-specific mechanic lost.

Source: Seyag B via Deck (TASK-290 AC#4).
<!-- SECTION:DESCRIPTION:END -->
