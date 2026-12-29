---
id: TASK-970
title: >-
  Bot-client import builder collapses an explicit null to undefined for every
  nullable field, so a re-import never clears
status: Merged
merged_into: TASK-1873
assignee: []
created_date: '2026-09-13 21:39'
updated_date: '2026-12-23T06:31:59Z'
labels:
  - 'area:bot-client'
  - 'size:S'
  - 'state:ready'
dependencies: []
priority: low
ordinal: 966000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/bot-client/src/commands/character/import.ts builds the gateway payload with `field: data.field ?? undefined` for every nullable field, customFields included (grep -n "?? undefined" services/bot-client/src/commands/character/import.ts). The gateway now distinguishes the two (TASK-948, PR 2416: explicit null clears a Json? column to SQL NULL; absent leaves it), so an export file carrying null for a field re-imported into an EXISTING slug keeps the previous value instead of clearing it. Surfaced by the PR 2416 review round 5. Not a defect for a fresh import (nothing to clear) and applies uniformly to every nullable field in that builder, not customFields alone.
Owner ruled 2026-09-13: leave it alone, a null field in an import file is skipped and not a clear; record that with a one-line comment at the builder saying null means skip on purpose. Build as ruled.
Fix shape if the ruling is clear: forward null as null for the nullable fields (the gateway update schema already accepts null for customFields; check each other nullable field schema before forwarding) and pin one re-import case in the command test.
Acceptance: either the ruling is recorded at the builder as a comment and the task closes, or a re-import with a null field clears the stored value and a test pins it.

Folded into TASK-1873 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1873 tracks it.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-09-13 22:10
---
Owner ruling 2026-09-13: leave it alone — a null field in an import file is skipped, not a clear. An import file is additive by intent; clearing is what the dashboard and the update route are for. Build: a one-line comment at the builder recording that null means skip on purpose.
---
<!-- COMMENTS:END -->
