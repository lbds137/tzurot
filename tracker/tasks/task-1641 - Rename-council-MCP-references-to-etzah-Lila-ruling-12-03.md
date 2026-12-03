---
id: TASK-1641
title: Rename council MCP references to etzah (Lila ruling 12-03)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-03T22:05:43Z'
updated_date: '2026-12-03T23:01:46Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1622000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila renamed the council MCP server to etzah (ruling 12-03 17:02, relayed by Deck); its tools are now mcp__etzah__*, and the machine surfaces (shared memory, global CLAUDE.md) already carry the new key.

What:
1. .claude/settings.json - add mcp__etzah__* beside the existing mcp__council__* allow rule. KEEP the old rule until every session has restarted: old-name sessions still resolve the old key (Deck instruction).
2. Tracked prose hits (git grep -l mcp__council): settings.json (item 1), tracker/docs/doc-69 (update prose to the new key), tracker archive task-357 (archive is history - no edit).
3. Per Deck: the tzurot-b and tzurot-boot-b checkouts need the same allow rule - if settings.json is the shared tracked file, one PR covers all three; verify at pickup, hand the B part to Tzurot B only if a separate file is involved.

Fold into the next process-work PR in the area (the seyag 0.3.266 hook port PR is the likely carrier); low urgency per Deck. Related: TASK-1640 (same next-PR window), doc-69.
<!-- SECTION:DESCRIPTION:END -->
