---
id: TASK-1725
title: >-
  Force-push rule wording: cloud readers, sanctioned cases, prefix list, perf
  reason (PR 2900 review items)
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-09T06:05:38Z'
updated_date: '2026-12-20T02:22:52Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1696000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2900 (merged 60993bba) reworded the force-push ask in .claude/rules/00-critical.md. Its review left wording items that a reader without the seyag hook can misread: the exception reads as permission, the sanctioned cases are only referenced, the excluded prefixes are not listed against the SYG_FORCE_PUSH_ALLOW config, and perf/* is excluded with no stated reason.

What: (1) say that the lease-mode exception is local hook behavior and that a cloud unit has no hook, so it must still ask; (2) name the sanctioned cases in the rule instead of referencing them; (3) list the excluded prefixes (chore/*, dependabot/*, build, perf, style, revert) and tie them to the env config; (4) state why perf/* is excluded or drop the exclusion.

Acceptance: the rule text lets a reader with no hook reach the same ask decision as the hook, checked against the guard probes (bare --force asks, --force-with-lease on an allowed feature branch passes in lease mode).
<!-- SECTION:DESCRIPTION:END -->
