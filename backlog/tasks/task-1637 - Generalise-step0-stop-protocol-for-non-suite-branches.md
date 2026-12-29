---
id: TASK-1637
title: Generalise .claude/cloud/step0.md stop protocol for non-suite branches
status: Merged
merged_into: TASK-1894
assignee: []
created_date: '2026-12-03T16:59:30Z'
updated_date: '2026-12-23T06:39:36Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1618000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: step0.md item 3 (the setup_rc=1 stop) assumes the started branch is cloud-test/<run> and derives the results directory from that name; implementation units launch on --branch <type/description> (PR #2879), where the protocol produces a nonsense <run> and would commit cloud-results/ onto a would-be-PR branch. Premise cite: .claude/cloud/step0.md item 3.
What: generalise the stop protocol - either a generic results path keyed on the branch name, or a documented implementation-unit variant (push a stop report to the round's sibling ref cloud-results/<unit-name>/r<N>, SETUP STOP first line, stop reason beneath; the feature branch is not pushed on a setup stop). The success-path report-commit case is handled by the sibling-ref report path (the unit pushes reports to per-round refs cloud-results/<unit-name>/r<N> (report file cloud-results/<unit-name>/report.md), never onto the PR branch) in the tzurot-orchestration skill, so this task stays scoped to the stop path.

Folded into TASK-1894 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1894 tracks it.
<!-- SECTION:DESCRIPTION:END -->
