---
id: TASK-1661
title: Investigate one-off hook-probe banner mismatch on the cloud VM
status: Deferred
assignee: []
created_date: '2026-12-04T21:21:53Z'
updated_date: '2026-12-04T22:06:35Z'
labels:
  - area:ci
  - size:S
dependencies: []
priority: low
ordinal: 1634000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: cloud suite run prepush-slice2-bc019df6e4-20261204T203129Z (2026-12-04) red-d the whole quality tier on ONE develop-code-commit-guard probe case — "override: an auto-stage commit in a double-quoted span still blocks" FAILed with exit 2 correct but the expected banner phrase (cannot be verified) missing from the captured output. Single datapoint: passes locally on the same tree, passed on the VM the day before (cross-spawn run), passed in the re-run (prepush-slice2-add1a2ac8a). Cost measured: one wasted ~15-min VM suite run and a delayed stamp.
What: make the case diagnosable or deterministic — run_msg FAIL output should print the hook actual banner text (today it prints only the missing needle), and the case should be re-tested for environment sensitivity (locale/collation, fixture-worktree index state) on the VM.
Acceptance: either a proven-deterministic case (or an environment guard) or a FAIL path that prints actual output; one subsequent cloud suite run with zero unexplained probe failures.
Promote when: a second unexplained probe-case failure appears in any cloud suite run.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (a SECOND unexplained probe-case failure in any cloud suite run) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->
