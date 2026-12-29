---
id: TASK-1989
title: Facts about a deleted person stay deleted when older episodes are read again
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T20:27:56Z'
updated_date: '2026-12-29T15:53:10Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1947000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: account deletion removes facts tagged with the person's name once. Episodes that belong to other people stay, and fact extraction may read them later (a waiting batch, a retry, a backfill).

What: decide between saying this plainly in the privacy policy and a check when facts are saved (for example a time-limited salted hash of the deleted names). Also look at facts tagged with a kind other than user. First measure on dev how often such tags occur. Policy wording goes with TASK-1969 and needs the owner.

Acceptance: the choice and its reason are written here; if code is built, a test deletes a person, extracts an older episode that names them, and finds no fact tagged with them.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-12-29T15:53:09Z

---

Dev measurement (2026-12-29, read-only): 28,104 total facts (24,935 active, all with tags, 0 null persona_id); 48,738 live memories, 11,161 unextracted (120 <=7d, 11,041 >7d); 2 rows in retention_purge_log. Cross-user non-namesake entity_tags matches (distinct facts): person: 531 (330 same-char, 201 never-talked-to-char, 530 without user: tag), user: 248 (194 same-char, 55 never-talked-to-char), character: 89 (50 collide with bot character names), contact: 12, entity: 10, other: 9, peer: 7, member: 4, friend: 4, creature: 3, family: 3, relation: 3, plus 1 each across 12 ad-hoc prefixes.

Owner rulings (Lila, 2026-12-29): (1) Build 90-day salted-hash suppression at fact-extraction save time (per-erasure salted SHA-256 hashes of deleted names, dropping matching facts from pre-deletion episodes with oldestSourceAt <= erasedAt, keeping namesake protection) plus a privacy policy note. (2) Sweep and suppress user:<name> across all characters as today, plus person:<name> only for characters (personality_id) the deleted user had really talked to (memories, conversation_history, or memory_facts). Leave the other 201 person: matches, character:, and ad-hoc kinds alone. Keep the namesake guard. (3) The exact privacy policy wording goes to Lila for approval before it ships (filed as Needs Lila + follow-up state:owner docs task).

---
<!-- COMMENTS:END -->
