---
id: TASK-2025
title: Add optional per-character colour field to Personality
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-12-30T06:27:03Z'
updated_date: '2027-01-02T08:06:35Z'
field_updated_at:
  status: '2027-01-02T08:06:35.744Z'
  assignee: '2027-01-02T08:06:35.745Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1983000
workflow_history:
  - at: '2027-01-02T08:06:35Z'
    from: To Do
    status: In Progress
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: `TASK-1003` (character replies as cards in DMs) needs an optional colour each character specifies for its card edge, falling back to a default when unset. Character colour belongs to the character and its owner, not the config cascade.

What:
- Add an optional nullable colour field on `Personality` (not in `ConfigOverridesSchema` / config cascade).
- Allow editing/clearing it on the character edit screen.
- Include it in character export/import.
- Use a default colour when unset (The owner floated distinct defaults for test bot vs real bot — decide/confirm with the owner when wiring `TASK-1003`).
- Colour is decoration only: the character's name is always written out in words.

Acceptance:
- Migration + schema + API + character edit UI + export/import round-trip tests pass.
- Clearing the colour returns to the default.
- `TASK-1003` links to this card as its only dependency for the final card look.
<!-- SECTION:DESCRIPTION:END -->
