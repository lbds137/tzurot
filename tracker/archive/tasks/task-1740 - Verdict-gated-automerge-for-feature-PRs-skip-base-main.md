---
id: TASK-1740
title: Verdict-gated automerge for feature PRs (skip base main)
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-10T17:04:32Z'
updated_date: '2026-12-10T17:05:10Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
ordinal: 1709000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Tzurot is the only code repo without automerge (Seyag TASK-394 baseline flags it as drift). Lila 12-10 10:42/10:47: automerge for every PR except release PRs (base main), and it MUST pass the Claude PR review verdict via GitHub Actions - only on clean approval (PASS; lows ride the carried-lows file).
What: copy the automerge job shape from machloket-server .github/workflows/claude-code-review.yml (line 141 automerge: needs claude-review): merges only when the review comments last line is VERDICT: PASS <head sha> for this run exact head; skip when base.ref == main; Dependabot keeps the template all-green merge unless base is main. Add the verdict-line paragraph + HEAD SHA to the feature-review prompt; split the no-post verify into a feature verdict check (machloket shape) and the release count-only check. Lands via a MAIN-CUT PR per guard:workflow-sync (tzurot-git-workflow skill, Claude workflow changes target main).
Acceptance: actionlint clean; prettier clean; guard:workflow-sync passes on the main-cut PR; cloud suite green on the exact tree; PR merged by hand; release:finalize resyncs develop; first real feature PR merged by the job is the live canary.
<!-- SECTION:DESCRIPTION:END -->
