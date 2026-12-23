---
id: TASK-1915
title: >-
  Finish the export wording: retention DM, policy heading, recaps built from
  deleted messages
status: To Do
assignee: []
created_date: '2026-12-23T20:18:33Z'
labels:
  - area:legal
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1874000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 3059 took forgotten and deleted rows out of the account export. Its review and a follow-up search found user-facing texts that still promise more than the export gives.

What:
- services/bot-client/src/services/retentionNotice/noticeContent.ts, OPTION_BULLETS: the retention DM says "for a full export". Say what the policy says ("a copy").
- services/bot-client/src/commands/settings/index.ts: the `data` group description says "export everything". Changing it also changes command-manifest.json and the CommandHandler snapshot, and needs a command redeploy.
- docs/legal/PRIVACY_POLICY.md, data-rights list: the bullet is still headed "Export everything". Rename it, for example "Export your data".
- The export notes and the policy say deleted messages are not included. Recent-days recaps and memory summaries written from a message before it was deleted may still paraphrase it. Check which of them the delete paths clear (docs/reference/architecture/turn-stores.md), then word the notes and the policy to match.

Agree the wording with the Deck session, as for PR 3059. Bump "Last updated" in the policy.

Acceptance: no user-facing text promises a full export; the notes and the policy say what derived text can still hold, matching the code; the tests that pin the DM text are updated.
<!-- SECTION:DESCRIPTION:END -->
