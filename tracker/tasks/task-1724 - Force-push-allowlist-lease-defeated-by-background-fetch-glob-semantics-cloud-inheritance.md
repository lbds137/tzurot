---
id: TASK-1724
title: >-
  Force-push allowlist: lease defeated by background fetch; glob semantics;
  cloud inheritance
status: To Do
assignee: []
created_date: '2026-12-09T04:49:50Z'
labels:
  - area:hooks
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1695000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2900 allows --force-with-lease on SYG_FORCE_PUSH_ALLOW branches. claude-review (e622beb76 era) raised three open items, none addressed in #2900.

What:
1. Bare --force-with-lease compares against the local remote-tracking ref, so a background git fetch (session-start sweep, monitors, IDE) can refresh it and defeat the lease. Options: have seyag lease mode accept --force-if-includes, or set push.useForceIfIncludes=true in dev setup. Update the snippets at tzurot-git-workflow SKILL.md:297 and tzurot-review-response SKILL.md:73.
2. Probe whether SYG_FORCE_PUSH_ALLOW globs cross / (feat/a/b). State the semantics in the allowlist docs.
3. Settle whether .claude/settings.json env reaches cloud units; if it does, the never-rewritten promise in tzurot-orchestration Cloud dispatch relies on the spec alone. Consider settings.local.json.

Acceptance: each item answered with a probe or a recorded decision.
<!-- SECTION:DESCRIPTION:END -->
