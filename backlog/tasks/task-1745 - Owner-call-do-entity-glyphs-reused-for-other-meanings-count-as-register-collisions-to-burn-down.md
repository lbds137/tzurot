---
id: TASK-1745
title: >-
  Owner call: do entity glyphs reused for other meanings count as register
  collisions to burn down?
status: To Do
assignee: []
created_date: '2026-12-13T14:54:19Z'
updated_date: '2026-12-13T15:16:29Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1712000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the no-raw-entity-glyphs ratchet (TASK-1643 slice 1) froze 54 raw ENTITY_EMOJI glyph literals across 31 bot-client files. Some name the entity (fixable by composing through entityTitle()/ENTITY_EMOJI); others reuse the glyph for a different meaning, which design-system spec section 2.2 calls a register collision. Examples: 👤 Appearance on a character page (persona glyph), ⚙️ Settings section titles and the system-settings fallback (preset glyph), 🏷️ for sticker vision (alias glyph), 🚫 for an Off option (denial glyph), 🧠/🤖 for extraction settings, 📜 for context-sharing options.

Per-glyph counts (literals/files): character 4/4, persona 5/5, preset 5/5, memory 8/8, history 4/2, channel 5/5, model 2/2, voice 8/7, apiKey 0/0, denial 5/4, shapes 2/2, alias 6/6.

Owner question: Should glyph reuse for a different meaning (e.g. ⚙️ Settings, 👤 Appearance, 🏷️ sticker vision) be burned down as a register collision, or is semantic reuse acceptable where context disambiguates?
Recommendation: burn down — reuse is the drift class the registry exists to stop, and a new non-register glyph per meaning (e.g. 🔧 for settings) keeps each glyph one meaning; the ratchet makes it incremental, no big-bang sweep.

What: on a burn-down answer, a sweep task per heavy file (settingsConfig.ts 7, systemSettingsConfig.ts 5, viewPages.ts 4) choosing replacement glyphs; on an accept answer, record the exemption class in the design doc and decide whether the rule should skip it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner decision (Lila, 2026-12-13): phase them out - one emoji, one meaning. Reused entity glyphs are register collisions; swap them for a distinct glyph file by file as the ratchet shrinks, no big-bang sweep. Next: per-file sweep, heaviest first (settingsConfig.ts, systemSettingsConfig.ts, viewPages.ts).
<!-- SECTION:NOTES:END -->
