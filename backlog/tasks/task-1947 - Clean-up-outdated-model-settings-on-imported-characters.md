---
id: TASK-1947
title: Clean up outdated model settings on imported characters
status: Merged
merged_into: TASK-1624
assignee: []
created_date: '2026-12-24T19:18:03Z'
updated_date: '2026-12-24T19:21:10Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1905000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila, 2026-12-24: "at some later point we may want to clean up e.g. model settings that were imported that are way out of date". The removed shapes.inc importer (PR 3053) made one preset in llm_configs per imported character and set it as that character's default in personality_default_configs, with the model copied from shapes.inc. Those model names were not checked for this card.

What: start read-only, in dev and prod. Count the imported characters whose default preset names a model that OpenRouter no longer lists or redirects, and how many different people own them. Then check what really happens in a reply: does the character default decide the model, or does the user or global default win, and what does the bot do when the model is gone. Only after that, propose a cleanup.

Limits: changing production rows needs a yes from Lila, given with the counts. Some imported characters belong to other people, so their choices are not overwritten silently.

Acceptance:
- The counts and the answer to what a reply does with such a preset are on this card.
- Either Lila has approved a cleanup and it ran, or the card says why none is needed.

Ruled out as a separate card 2026-12-24: folded into TASK-1624. Imported model settings are ordinary presets, and that card already covers every preset and the character settings pointing at them.
<!-- SECTION:DESCRIPTION:END -->
