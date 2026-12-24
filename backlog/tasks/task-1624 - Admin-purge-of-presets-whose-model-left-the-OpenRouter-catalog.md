---
id: TASK-1624
title: Admin purge of presets whose model left the OpenRouter catalog
status: To Do
assignee: []
created_date: '2026-12-01T16:58:00Z'
updated_date: '2026-12-24T19:20:58Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies:
  - TASK-1182
priority: medium
ordinal: 1609000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Idea from Lila (2026-12-01, via Deck; priority "low or medium", she picked neither, filed low; design to be figured out later).

Why: TASK-1182's catalog check now alerts in the owner log when a configured model id no longer resolves (2026-12-01 11:48 ET: "Gemini 2.5 Pro (global preset)", `google/gemini-2.5-pro`). Turns using it fall to the fallback chain until someone re-points it, and there is no bulk way for the admin to clear out dead presets.

What: an admin-only way to see every preset whose model no longer resolves against the OpenRouter catalog, as a paginated browse list, with a button to purge them all (behind a destructive confirm).

Shape options, not decided:
- a new `/admin` slash command that opens the list; or
- reuse the existing preset browser (shared component, or extend it), adding an admin-only "purge unresolved" button when the bot owner opens it.
Check the preset browser's browse/pagination code before choosing (see TASK-190 on its pagination cost).

Required (Lila 2026-12-01): the purge also clears every user override that points at a purged preset (per-character overrides and user default presets), so those users fall back to the global defaults. Character settings that point at a purged preset are reset too (Lila 2026-12-01: they also override the global defaults), so those characters fall back to the global defaults as well. Check the cascade for every place a preset id is stored (see doc-15 Theme-Preset-Cascade) so nothing is left pointing at a deleted preset; the confirm should say how many overrides and character settings it will clear.

Scope (Lila 2026-12-01): ALL presets, global and user-owned alike. TASK-1182's check covered admin-default, free-default and global presets only, so the list needs the same resolver run over user presets too. The list should show each preset's owner.

Design note: reuse TASK-1182's resolver so "unresolved" means the same thing in the alert and the list, and a catalog outage never reads as "all unresolved".

Second request (Lila, 2026-12-24, via Deck): "also at some point I need to clean up all OpenRouter presets that don't have their backing models anymore. ideally I could just do it in bulk idk". Priority raised from low to medium by the Deck session; Lila has not set one.

Also covers imported characters (Lila, 2026-12-24, via Deck): "at some later point we may want to clean up e.g. model settings that were imported that are way out of date". The removed shapes.inc importer made one preset per imported character and set it as that character's default (personality_default_configs), so the same resolver and count find them. TASK-1947 was folded in here.

First step, read-only, dev and prod, counts and model ids only:
- presets whose model no longer resolves, split into global, user-owned and made by the importer, and how many people own them;
- user overrides, user defaults and character settings that point at them;
- imported presets whose model still resolves but is very old: list the model ids, because this check would not flag them.
The counts tell whether a screen is needed at all. Purging anything in prod is Lila's decision, with the counts in front of her.
<!-- SECTION:DESCRIPTION:END -->
