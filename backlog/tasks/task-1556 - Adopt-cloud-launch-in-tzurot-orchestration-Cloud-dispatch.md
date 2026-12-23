---
id: TASK-1556
title: Adopt cloud-launch in tzurot-orchestration Cloud dispatch
status: Done
assignee: []
created_date: '2026-11-25T22:56:00Z'
updated_date: '2026-12-04T14:37:59Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1549000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Deck Platform shipped cloud-launch (deck-platform de71856), a generic claude --cloud launcher that pins the base by sha, refuses a base not on origin, logs each attempt (--list), and parses success instead of assuming it. The tzurot-orchestration Cloud dispatch section hand-rolls the same launch (prompt file, two-line launcher, script -qfec). What: replace the launch steps with cloud-launch, move the step-0 block into .claude/cloud/step0.md (cloud-launch reads it), and check its Delivery section against the skill (push branch, no PR, report via get_run_log). Report any gaps to the Deck Platform session. Related: TASK-1091, TASK-1109 (permission-mode auto on the launcher), TASK-1111. Acceptance: the skill section names cloud-launch as the launch path, and one real cloud unit launched through it; at acceptance, sweep the launch-block hedges (--permission-mode auto unverified; not yet exercised end-to-end; the launch.log print-reader claim) — the first real launch retires or re-cites each.

Update 2026-12-03 (PR #2879): the skill now names cloud-launch; reports are read from the per-round sibling refs cloud-results/<unit-name>/r<N> (get_run_log is absent in every installed harness); acceptance unchanged — one real cloud unit through cloud-launch, then Done.

Update 2026-12-04 (acceptance, unit TASK-1573): one real cloud unit launched through cloud-launch (--repo tzurot, --class implementation, --permission-mode auto, base dac124071f) and delivered end to end — gates green on the VM (purpose canary then the full ai-worker suite, typecheck, typecheck:spec, prettier, lint), feature branch pushed, r1 report read back from cloud-results/task-1573/r1. Hedge sweep: launch.log print-reader claim RETIRED as false (launch.log holds launcher output only; the sibling ref is the sole read path); "not yet exercised end-to-end" RETIRED; --permission-mode auto: the unit ran unattended, consistent with auto being honoured, but the direct probe of the flag handling is still owed — re-cited, rides the TASK-1640 doc sweep.
<!-- SECTION:DESCRIPTION:END -->

## Notes

Deck Platform (2026-11-25): `cloud-launch --permission-mode auto` landed in deck-platform 1c47f48, which also covers TASK-1109. Check that it is live with `cloud-launch --help | grep permission-mode`. The first auto launch is the probe for whether a --cloud session actually starts in the mode passed; report what it shows to Deck Platform.
