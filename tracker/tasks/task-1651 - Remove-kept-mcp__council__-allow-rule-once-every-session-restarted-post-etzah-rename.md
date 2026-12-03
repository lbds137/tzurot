---
id: TASK-1651
title: >-
  Remove kept mcp__council__* allow rule once every session restarted post-etzah
  rename
status: To Do
assignee: []
created_date: '2026-12-03T23:40:44Z'
updated_date: '2026-12-03T23:41:41Z'
labels:
  - area:repo
  - size:S
  - state:observable
dependencies: []
priority: medium
ordinal: 1628000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1641 (PR #2880) added mcp__etzah__* beside the kept mcp__council__* allow rule in .claude/settings.json; the old grant stays until every session restarted. A stale wildcard permission reads load-bearing to any reader and keeps widening the allow surface while it lingers. Earns medium: permission-surface hygiene on a public repo.
What: remove the mcp__council__* line from .claude/settings.json permissions.allow; grep-verify no tracked surface still routes on the old name; confirm the sibling checkouts (tzurot-b, tzurot-boot-b) picked up the etzah rule first. Note (review round 2 on PR #2880): only the settings rule is removed — the `council` alternation in .claude/hooks/skill-eval.sh stays, it is also the plain-English trigger ("brainstorm with the council").
Promote when: Lila confirms all checkouts restarted after 2026-12-03, or the next settings-touching PR verifies it with her.
<!-- SECTION:DESCRIPTION:END -->
