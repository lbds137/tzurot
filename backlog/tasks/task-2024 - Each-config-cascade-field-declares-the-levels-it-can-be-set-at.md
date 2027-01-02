---
id: TASK-2024
title: Each config cascade field declares the levels it can be set at
status: Done
assignee: []
created_date: '2026-12-30T06:10:19Z'
updated_date: '2027-01-02T06:57:32Z'
field_updated_at:
  status: '2027-01-02T06:57:32.631Z'
  assignee: '2027-01-02T06:57:32.631Z'
  content: '2027-01-02T06:57:32.631Z'
labels:
  - area:common-types
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1982000
workflow_history:
  - at: '2027-01-02T01:17:47Z'
    from: To Do
    status: In Progress
  - at: '2027-01-02T06:57:32Z'
    from: In Progress
    status: Done
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila wants this standardised before `TASK-1003` adds a third one-off restriction. Today there are two ad-hoc mechanisms:
1. `voiceTranscriptionEnabled` is admin-only via a separate settings list and comment in `services/bot-client/src/utils/dashboard/settings/settingsConfig.ts` (~254-308).
2. `USER_OPT_IN_ONLY_FIELDS` + `NO_OPT_IN_ENABLE_TIERS` in `packages/common-types/src/schemas/api/configOverrides.ts` prevent personality and channel tiers from enabling two sharing fields while still allowing them to disable or clear.

Shape:
- One table beside `ConfigOverridesSchema`, required for every field by TypeScript, declaring per field which cascade levels may set it, with an optional per-level value rule so case (2) is an entry rather than a special case.
- Everything reads that table: which settings each dashboard shows, what the gateway accepts on write (clear rejection message, not a silent drop), and what the resolver ignores when an old row holds a value at a level that is no longer allowed. Hidden in the menu but still writable through the API would be half a rule.
- Queue: before `TASK-1003`, which will be its first new user.

Acceptance:
- Both existing cases moved onto the table and their old special code removed.
- No change in behaviour for any existing field, proved by a test over every field and level.
- Adding a field without declaring its levels fails to compile.
- Clearing an old value stays possible at every level.
- Keep it a small refactor: no new levels, no settings UI, no per-server configuration of the table.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3223 (commits a112e04b3, e4db8c4c5; merged 2027-01-02).
<!-- SECTION:NOTES:END -->
