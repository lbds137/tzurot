---
id: TASK-1902
title: Convert the old per-character memory lists to switches, then retire the lists
status: To Do
assignee: []
created_date: '2026-12-23T10:53:51Z'
labels:
  - area:db
  - size:M
  - state:dependent
dependencies: []
priority: medium
ordinal: 1861000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: since TASK-1763 slice 4 each character has its own switches for condensed memories and the recent-days recap, stored by id in characterMemorySwitches. The older slug lists in admin_settings are still read as a fallback, so there are two places that can decide the same thing. A slug list also loses a character when it is renamed.

What: (1) after 3.1.0 is live in prod, turn each list entry into an explicit switch for that character, leaving any choice already made on its page alone. This writes prod data, so Lila approves the run with a fresh count first. (2) Decide what archive promotion writes instead of appending to the slug list. (3) One release later, stop reading the lists and drop the keys and their admin settings. Never convert the lists in place: during a deploy the old readers would drop every character.

Waits on: the 3.1.0 release. Grounding: docs/local/slice4-grounding.md (local only).

Acceptance: every character that was on a list has the same behaviour through its own switch, shown by a before and after count; no code reads the slug lists; the admin pages no longer show them.
<!-- SECTION:DESCRIPTION:END -->
