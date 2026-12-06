---
id: TASK-1687
title: >-
  Process failures surface only at pre-push or the PR-body gate: shift the
  checks left (mining w1115-18)
status: To Do
assignee: []
created_date: '2026-12-06T09:54:22Z'
labels:
  - area:skills
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1660000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: session mining w1115 (recurring since w1101-18): failures surface only at pre-push or at the PR-body gate - a tracker file committed on the wrong branch, 17+ pr-body-ref-gate attempts in one unit. Also prod caching was reported "confirmed" from a cache WRITE while cache reads stayed at zero; Lila re-checked twice and the Console was not checked.
What: (1) run the PR-body gate --check on the body file BEFORE gh pr create (skill step or hook); (2) commit tracker files before any branch switch; (3) caching runbook: a cache claim needs a read hit (Console or API usage cache_read tokens), never only a write.
Close-out: reply to the mining closure as "w1115-18 SHIPPED <sha>" or "RULED-OUT <reason>" via Deck.
Source: docs/local/deck-findings-1206-mining.md.
Acceptance: all three land as skill steps or hooks, each run once in the failure state it detects.
<!-- SECTION:DESCRIPTION:END -->
