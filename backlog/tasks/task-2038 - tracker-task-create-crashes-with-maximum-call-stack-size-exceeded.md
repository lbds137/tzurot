---
id: TASK-2038
title: tracker task create crashes with Maximum call stack size exceeded
status: Done
assignee: []
created_date: '2027-01-01T05:25:00Z'
updated_date: '2027-01-01T18:38:47Z'
field_updated_at:
  status: '2027-01-01T18:38:47.851Z'
  assignee: '2027-01-01T18:38:47.851Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1995000
workflow_history:
  - at: '2027-01-01T18:38:47Z'
    from: In Progress
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: `pnpm tracker task create` (the pinned `backlog.md` CLI, 1.57.4) crashes with "Maximum call stack size exceeded" on every attempt — single-line and multi-line descriptions, several label shapes, on an idle machine (6 attempts, 2027-01-01 05:18–05:25 UTC). `task edit` works, and `pnpm ops backlog` parses the store clean, so the crash is in create's own code path of the CLI, not store corruption. Task filing currently works only via hand-written files on an existing card's frontmatter shape (how TASK-2035–2037 landed).

What: first candidate — bump `backlog.md` (pinned 1.57.4 in package.json:88; upstream latest is 2.1.1) and verify the store migrates plus `task create` works (a major bump: check the changelog for store-format migration before running it against ~200 task files, and keep the bump in its own PR). Second candidate if the bump is heavy or does not fix it: report upstream with the repro.

Widened 2027-01-01 (during TASK-2033 grounding): `pnpm tracker doc search <term>` crashes the same way (Maximum call stack size exceeded, exit 1), so the surface is wider than create alone — the bump-then-upstream plan covers both call paths.

Same-seam merge (2027-01-01): absorbs TASK-2029 (filed 12-31 per Deck after their triage, same crash on backlog 1.57.4). 2029's diagnostic detail worth keeping: Deck's scratch-clone probes — a backlog folder alone creates cards fine; a clone with origin pointed at the local folder creates fine (twice, once with the exact probe command); the same clone with origin at the real GitHub address produced no result (killed by a 55 s timeout). Open suspect there: `backlog.config.yml` `remote_operations: true` / `check_active_branches: true` — the step talking to the real remote, NOT confirmed; the config-flag bisect stays a second diagnostic if the bump doesn't fix it.

Acceptance: `pnpm tracker task create` lands a real task without crashing, on the pinned version, and the store round-trips through `pnpm ops backlog` clean.

Promote when: the next time a session needs to file a task and the hand-written fallback is error-prone, or when a backlog.md 2.x migration is otherwise scheduled.
<!-- SECTION:DESCRIPTION:END -->
