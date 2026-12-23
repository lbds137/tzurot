---
id: TASK-1913
title: >-
  Leave forgotten memories and facts out of the account export, and correct the
  privacy policy on retroactive forget
status: Done
assignee: []
created_date: '2026-12-23T18:40:54Z'
updated_date: '2026-12-23T20:18:31Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1872000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner ruled on 2026-12-20 that /memory incognito forget may soft-delete, on condition that forgotten memories stay out of the account export ("Soft, but out of export"). PR #2990 shipped the soft delete without the export half. The answer reached this repo on 2026-12-23.

Observed on main (b0baac54f) and develop (14efd438d), by reading the code:
- AccountExportAssembler.ts, assembleAccountExport: the memory and memoryFact queries filter by personaId only, so rows with visibility 'deleted' are exported. AccountExportMarkdown.ts prints them with a "deleted" marker.
- docs/legal/PRIVACY_POLICY.md, the "Memory" bullet, is wrong since #2990: it says rows are hard-erased "when you use incognito's retroactive forget", and calls that forget "hard-deleting".

What:
- Leave visibility 'deleted' memories and facts out of the export. The same filter covers /memory delete, a deleted Discord reply and a reroll, which write identical rows. Superseded facts with normal visibility are not forgotten and stay.
- Say so in the export README notes, and drop the marker branch in AccountExportMarkdown.ts if nothing can reach it.
- Correct the policy bullet: retroactive forget marks rows deleted, and rows marked deleted are not in the export. Say in the release notes that both changed.
- Sweep any other user-facing route that returns memories or facts.

Owner ruling, 2026-12-23: soft-deleted chat messages (conversation_history.deleted_at set) stay out of the export too. Because the export then no longer shows them, the export notes and the privacy policy both say that a deleted message or a rerolled reply is kept, marked deleted, until the daily cleanup removes it after 30 days (DAYS_TO_KEEP_SOFT_DELETED). Drop the "deleted" marker in messageMarkers as well.

Acceptance: a test exports a persona with live and deleted memories, facts and chat messages, gets only the live ones, and goes red without any one of the three filters; the privacy policy describes retroactive forget as it works; the sweep is listed in the PR.
<!-- SECTION:DESCRIPTION:END -->
