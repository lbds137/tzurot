---
id: TASK-1885
title: Retire the old BACKLOG wording in the hooks and the rule/doc follow-ups
status: To Do
assignee: []
created_date: '2026-12-23T06:36:28Z'
labels:
  - area:hooks
  - area:repo
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1845000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

Notes: Dead BACKLOG alternatives seen at .claude/hooks/board-commit-branch-gate.sh:665 and cwd-drift-guard.sh:367-369 (cites drift; recheck skill-eval.sh). Owner ruling 2026-11-20: remove them. TASK-1476 item 4 is already gone. "Inbox entry" survives in docs/reference/architecture/epic-identity-hardening.md:315. The planning files now live in planning/. TASK-1475 (runtime comments) stays a separate card.

What:

- [ ] TASK-1474: Retire dead BACKLOG.md alternatives in hooks
  Acceptance: no BACKLOG.md alternative remains in .claude/hooks or .husky scripts; all registered probes green; live-path behavior unchanged.
- [ ] TASK-1476: 06-backlog.md follow-ups from PR 2772 round 6
  Acceptance: all four applied; pnpm ops lines:check and pnpm ops backlog green.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
