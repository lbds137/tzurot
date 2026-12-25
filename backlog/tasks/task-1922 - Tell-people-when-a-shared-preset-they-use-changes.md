---
id: TASK-1922
title: Tell people when a shared preset they use changes
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T01:29:50Z'
updated_date: '2026-12-25T12:58:50Z'
labels:
  - area:api-gateway
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1881000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a shared preset can be edited or un-shared by its owner while other people have it picked. Their replies move to the new settings and nothing tells them.

What: owner ruling 2026-12-23: "Allow, and tell people". The edit stays allowed. Each person using the preset gets a one-time note on their next reply, un-sharing included. No show-once notice exists yet (the nearest is notifiedAt on the retention DMs), so this needs a small design first, probably with a schema change. The edit path is the update handler in services/api-gateway/src/routes/user/llm-config.ts; footer notices are built by buildNoticeLine in packages/common-types/src/constants/footerLines.ts.

Before merge: the exact wording of the note, and whether it shows for people who turned footers off, go to the owner.

Acceptance:
- A person who picked the preset sees the note once, on their next reply after a change of model or provider, and never again for that change.
- Un-sharing gives the note too.
- The person who made the edit, and people who do not use the preset, see nothing.
<!-- SECTION:DESCRIPTION:END -->
