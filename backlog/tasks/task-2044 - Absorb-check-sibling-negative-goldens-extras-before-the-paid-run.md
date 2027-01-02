---
id: TASK-2044
title: Absorb-check sibling negative goldens extras before the paid run
status: Done
assignee: []
created_date: '2027-01-01T22:34:03Z'
updated_date: '2027-01-02T01:43:53Z'
field_updated_at:
  status: '2027-01-02T01:43:53.533Z'
  assignee: '2027-01-02T01:43:53.533Z'
  content: '2027-01-02T01:43:53.533Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 2001000
workflow_history:
  - at: '2027-01-01T22:34:10Z'
    status: To Do
  - at: '2027-01-01T23:54:02Z'
    from: To Do
    status: In Progress
  - at: '2027-01-02T01:43:53Z'
    from: In Progress
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: 5 pre-existing negative goldens carry allowedExtras (tt-gaming-session, fic-ooc-real-fact, shared-lyric-alone, shared-quote-other-person, shared-forward); the PR 3219 round-2 review method (real-model cosine per extra vs the target violation at 0.8) was applied only to commit-rejected-name. Run the same measurement on those 5 before the paid eval run so it measures clean. From the PR 3219 round-3 class sweep. Also owns (PR 3219 round 4 finding 3): commit the measurement script to the repo - a packages/tooling dev command per the no-standalone-scripts rule (scripts/ is for one-offs), taking string pairs and printing greedy cosine vs FACT_EQUIVALENCE_THRESHOLD, so recorded numbers are reproducible and TASK-2043's sweep can reuse it. The current working copy is /tmp/cosine-measure-r3.mjs on the author's machine.
<!-- SECTION:DESCRIPTION:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Merged PR #3221 (a16a3d0438f072ad2434969dd9199d10b41f29c1). Added pnpm ops dev:eval-cosine (with --stdin) reading FACT_EQUIVALENCE_THRESHOLD = 0.8 from @tzurot/common-types, measured all 5 sibling negative goldens with the real bge-small-en-v1.5 model, and fixed the 4 absorbing allowedExtras (tt-gaming-session, shared-lyric-alone, shared-quote-other-person, shared-forward). Post-fix check: 43/43 pass. Re-check commit-rejected-name margin (0.7124-0.7450) if the embedder changes.
<!-- SECTION:FINAL_SUMMARY:END -->
