---
id: TASK-498
title: Codify pre-commit review panel in orchestration skill
status: Ruled Out
assignee: []
created_date: '2026-08-09T23:22:00Z'
updated_date: '2026-12-28T12:44:18Z'
labels:
  - area:process
  - size:S
dependencies: []
priority: medium
ordinal: 498000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2032 took 9 CI review rounds at ~5min+ each; most rounds 5-9 findings (silent field drops, ceiling parity, wording nits) were catchable by a local diff read before commit. A 3-agent pre-commit panel (correctness/seams lens, project-rules lens, wording/docs lens) converts CI cycles into cheap local reads.
What: after the PR 3 trial run, add a "pre-commit review panel" step to .claude/skills/tzurot-orchestration/SKILL.md (between "When the worker reports" full-diff read and the commit) with the three lens prompts and the decision rule for when to run it (multi-round-risk PRs, not trivial mechanical units). Also note the parallel-independent-units option with its Steam Deck OOM serialization caveat. Skill edits are review-gated: land via PR.
Acceptance: skill section merged; panel trial results (findings caught vs. later CI rounds on PR 3) recorded in this task before closing.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Ruled out 2026-12-28: the gate this asked for is now covered another way. Every PR gets an automated model review that must be read before merge, and the driver reads the full diff before committing; the shared core rules make a local pre-push review optional. A fixed three-agent panel on top would review the same diff again at a cost on every unit. The trial result this card asked to record was never written down here.
<!-- SECTION:NOTES:END -->
