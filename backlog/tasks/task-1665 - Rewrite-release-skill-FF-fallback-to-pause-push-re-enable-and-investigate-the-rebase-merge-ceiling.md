---
id: TASK-1665
title: >-
  Rewrite release-skill FF fallback to pause-push-re-enable and investigate the
  rebase-merge ceiling
status: To Do
assignee: []
created_date: '2026-12-05T02:57:51Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1638000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 12-04 ruling - the beta.256 landing proved the skill FF fallback dead under the current main ruleset (Solo Developer Branch Protection 5788828 allows only PR rebase merges, no bypass actors; GitHub rejected the FF push with GH013 Changes must be made through a pull request). The landing took the owners manual UI sequence: pause ruleset, push, re-enable.
What: (1) rewrite tzurot-git-workflow section 5 fallback to the pause-push-re-enable path with GH013 named as the refusal shape and the ruleset-verify step after re-enable; (2) investigate why GitHub rebase-merge fails at 132-134 commits (observed beta.256, twice) when the beta.239 record says ~117 choked and the skill claims ~200 - reconcile the three numbers so the threshold guidance is real.
Acceptance: skill section 5 carries the new path and the ceiling note cites the observed numbers; the ruleset-active verification step is in the procedure.
Found by: Deck timing the 2026-12-04 release landing; basis recorded by Lila in the ruleset pick.
<!-- SECTION:DESCRIPTION:END -->
