---
id: TASK-1977
title: >-
  Give characters only the name and pronouns of people who are nearby but not
  talking to them
status: To Do
assignee: []
created_date: '2026-12-27T16:38:59Z'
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
