---
id: TASK-1679
title: >-
  Never shorten a displayed model name: show the exact slug sent to the provider
  everywhere, shrink the label instead
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T09:49:15Z'
updated_date: '2026-12-06T16:53:28Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1652000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila ruling 2026-12-05 (relayed via Deck): never shorten a model name anywhere it is displayed - show the exact slug sent to the provider. The slug is a route signal: OpenRouter slugs carry the vendor prefix (z-ai/glm-5.3-flash), z.ai-direct slugs do not (glm-5.3-flash), so the bare form appears only when z.ai served it. Her words: the shortening was "a little overly aggressive". Also her ask: the preset browser should show the vendor prefix (/preset browse renders shortModelName(preset.model), browse.ts:138 and :238; autocomplete preset/autocomplete.ts:194 and :302 - per Deck code-read); openrouter/free currently renders as a bare "free".
Reverses: Fable footer spec ~/Projects/deck/fable-tzurot-footer-2026-12-03.md line 24 (drop vendor prefix) and line 85 (truncate at 24 chars), carried into TASK-1653 - reversal recorded there. Rest of that spec stands.
What: show the slug actually USED (after fallbacks/demotion) at every display site - footer, transcript, usage tables, preset browse + autocomplete, /inspect, model cards (shortModelName lives at packages/common-types/src/utils/modelNames.ts:14 per Deck; the footer strips elsewhere - find it). Save footer width by shrinking the Model: LABEL (glyph or no label). Re-check the footer length budget tests.
OWNER RULING 2026-12-06 (AUQ): no label - the footer shows the bare linked slug (e.g. "-# z-ai/glm-5.3-flash · 🎲 reroll"); "Model:" is dropped.
Source: docs/local/deck-findings-1205-pm.md section 4; docs/local/deck-free-tier-findings-1205.md item 6.
Related: TASK-1702 (transcript line becomes "via Mistral") also edits footerVocabulary.ts FOOTER_LABELS and the generated strip patterns; land the two together or back to back, and keep legacy "Model:" lines stripping from history.
Acceptance: no display site shortens a slug; footer budget tests updated and green; no "Model:" label (her 12-06 pick).
<!-- SECTION:DESCRIPTION:END -->
