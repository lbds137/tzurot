---
id: TASK-1778
title: >-
  guard:workflow-sync cannot detect the PR base in Claude Code cloud sessions
  (GraphQL 403) - add a REST fallback
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-17T20:37:26Z'
updated_date: '2026-12-20T11:47:16Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1734000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: cloud-test on a main-cut claude-workflow PR (ccr-lane tree df300d2eec, 2026-12-17) red the quality tier on this guard alone: its PR-base detection goes through GitHub GraphQL, which Claude Code cloud sessions block (HTTP 403), so it cannot see the PR, cannot self-skip on main-cut, and fails on the workflows-differ-from-main comparison that is TRUE by design there. All four real tiers (build/unit/component/integration) were green; guard:workflow-sync --base main passes locally with its own sanctioned skip message.

What: in packages/tooling/src/dev/check-workflow-sync.ts, fall back to the REST API for PR-base detection when GraphQL 403s - the guards own error text already names REST (gh api repos/<owner>/<repo>/pulls?head=<owner>:<branch>) as the available alternative. Keep the --base main override unchanged.

Scope note (Deck relay, Lila ruling 2026-12-17): a REST lookup cannot find a PR that does not exist yet, so it would NOT have helped the df300d2eec push (main-cut, no PR open at suite time) - that case is owned by the GITHUB_BASE_REF suite input for cloud runs and deck-platform TASK-666, which is building the permanent option. This task covers only the PR-exists-but-GraphQL-blocked case; keep it scoped there and do not fold the no-PR case in.

Acceptance: a cloud-suite run on a claude-workflow main-cut tree passes the quality tier (guard self-skips via the REST-detected PR base); a develop-landing branch still fails it on the VM (the REST fallback must not weaken that detection).
<!-- SECTION:DESCRIPTION:END -->
