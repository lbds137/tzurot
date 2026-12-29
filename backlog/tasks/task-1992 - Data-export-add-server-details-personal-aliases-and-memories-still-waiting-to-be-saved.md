---
id: TASK-1992
title: >-
  Data export: add server details, personal aliases and memories still waiting
  to be saved
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T20:31:59Z'
updated_date: '2026-12-29T18:57:37Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1950000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the export should hold what the bot stores about a person. AccountExportAssembler leaves out user_guild_infos, the person's own aliases and pending_memories.

What: add those three. Name the other stored kinds that stay out (held job results, diagnostic rows, preset notices, account activity dates) in the export notes. Usage rows and binaries are TASK-282.

Acceptance: the export contract test has a server-details row, an alias and a pending memory, and finds all three; the notes list what is left out.
<!-- SECTION:DESCRIPTION:END -->
