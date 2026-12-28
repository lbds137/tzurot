---
id: TASK-1977
title: >-
  Give characters only the name and pronouns of people who are nearby but not
  talking to them
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T16:38:59Z'
updated_date: '2026-12-28T07:40:51Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1935000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a character needs a profile (bio, timezone) for the people it talks with. For someone who is only present in the channel, a name and pronouns are enough. Owner decision 2026-12-27; group chats with people who take part stay as they are.

What: MemoryRetriever, ParticipantFormatter, participantTimezones, ContextAssembler. Server roles and join date are left out for people who are only nearby too.

Acceptance: tests for a nearby person and for one who takes part; /inspect shows the same thing. Policy wording needs the owner.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner decision 2026-12-28 (with TASK-1987): people with an account who are only nearby are listed with name and pronouns only; people without an account are not listed. Taking part = the active speaker, or the author of a stored user message in the window.
<!-- SECTION:NOTES:END -->
