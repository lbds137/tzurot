---
id: TASK-1871
title: >-
  Trim the always-loaded rules so driver sessions stop compacting every few
  calls
status: To Do
assignee: []
created_date: '2026-12-23T06:39:06Z'
labels:
  - area:rules
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1831000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the first call after a compaction already carries about 193k tokens and the compaction trigger sits near 217k, so driver sessions compact every 6 to 8 calls. Seyag measured 201 compactions in one Tzurot session from 12-20 to 12-23, with none repaying the rebuilt cache (peer measurement, not re-derived here). `.claude/rules/*.md` is 125,270 bytes, of which 03, 04 and 08 are already path-scoped.

What: move always-loaded passages that are procedure or reference, not constraint, out of rules 02, 05, 06 and 10 (14 to 18 KB each) into skills, docs/reference, or paths-scoped rules. Candidates: 05 stale-dist and branch-switch recipes and the PR monitoring outcomes; 06 residue mechanics; 10 passages that restate harness core.md. Method: /tzurot-doc-audit economy pass.

Acceptance: the always-loaded rule total drops by at least a third, every removed constraint is either still loaded at its decision point or has a hook or CI gate named, guards and lines baselines are updated in the same PR, and a fresh session start size is reported before and after.
<!-- SECTION:DESCRIPTION:END -->
