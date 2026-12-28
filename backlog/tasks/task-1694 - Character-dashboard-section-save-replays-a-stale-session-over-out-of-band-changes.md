---
id: TASK-1694
title: >-
  Character dashboard section save replays a stale session over out-of-band
  changes
status: Done
assignee: []
created_date: '2026-12-06T15:17:07Z'
updated_date: '2026-12-28T08:05:55Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1667000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a dashboard section save sends the whole Redis session snapshot plus modal values (services/bot-client/src/utils/dashboard/modalHelpers.ts:65; commands/character/dashboard.ts:117-122). /character voice set|clear and /character avatar write the DB without touching the session (voice.ts:140,196; avatar.ts:146,196), so the next section save can revert voiceEnabled, definitionPublic or tags. dashboardActions.ts re-fetches before toggles, the section-save path does not. Code-read only (TASK-1604 Edit Character retro). Related: after an admin slug rename the session stays keyed by the old slug (dashboard.ts:140-157).
What: send only changed fields, or re-fetch before merge; re-key or drop the session on slug rename.
Acceptance: a test saves a section after an out-of-band voice change and the voice setting survives.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Fixed in PR #3158 (28761eeb74ceb44d968c2167968c76751efe2cc3). Sends only changed section fields on character dashboard modal submit (filterChangedSectionValues reusing ModalFactory.collectInitialValues), preserves unchanged custom displayName on name edits, re-keys slug renames delete-before-set, updates stale round-trip comments, and folds carried low #2977 (a).
<!-- SECTION:NOTES:END -->
