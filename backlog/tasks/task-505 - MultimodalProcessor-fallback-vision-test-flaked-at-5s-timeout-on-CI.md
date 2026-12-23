---
id: TASK-505
title: >-
  MultimodalProcessor fallback-vision test flake: promote on a second occurrence
  (no timer in the exercised path)
status: Deferred
assignee: []
created_date: '2026-08-10 13:42'
updated_date: '2026-09-04 19:39'
labels:
  - 'area:ai-worker'
  - 'size:S'
dependencies: []
priority: low
ordinal: 505000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: unit-tests (ai-worker) went red on PR #2046 (an api-gateway-only diff) — MultimodalProcessor.test.ts "should use fallback vision model when personality has no vision model" failed at 5001ms, the default-timeout shape. Same suite green on the adjacent #2045 run and on local full runs, so it is a flake, not a regression. One observed occurrence; job rerun cleared it (verify on the rerun).
Fix shape: read the test for a real-timer wait on the fallback/retry path (missing fake timers, or a genuine retry delay reaching the runner); pin with vi.useFakeTimers or raise the per-test timeout only if the delay is intrinsic.
Acceptance: the test cannot hit the 5s wall under fake timers; no further CI flakes on untouched-package PRs.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (a second occurrence of the fallback vision flake) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:39
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): OWNER RULING (C4): leave filed as a watch. No setTimeout, retry or backoff exists anywhere in the exercised path, so the proposed fake-timer fix is a probable non-fix; one occurrence, cleared on rerun. Promote on a second occurrence; do not archive on a negative grep alone.
---
<!-- COMMENTS:END -->
