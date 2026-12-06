---
id: TASK-1679
title: >-
  Never shorten a displayed model name: show the exact slug sent to the provider
  everywhere, shrink the label instead
status: To Do
assignee: []
created_date: '2026-12-06T09:49:15Z'
labels:
  - area:bot-client
  - size:M
  - state:owner
dependencies: []
priority: medium
ordinal: 1652000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila ruling 2026-12-05 (relayed via Deck): never shorten a model name anywhere it is displayed - show the exact slug sent to the provider. The slug is a route signal: OpenRouter slugs carry the vendor prefix (z-ai/glm-5.3-flash), z.ai-direct slugs do not (glm-5.3-flash), so the bare form appears only when z.ai served it. Her words: the shortening was "a little overly aggressive". Also her ask: the preset browser should show the vendor prefix (/preset browse renders shortModelName(preset.model), browse.ts:138 and :238; autocomplete preset/autocomplete.ts:194 and :302 - per Deck code-read); openrouter/free currently renders as a bare "free".
Reverses: Fable footer spec ~/Projects/deck/fable-tzurot-footer-2026-12-03.md line 24 (drop vendor prefix) and line 85 (truncate at 24 chars), carried into TASK-1653 - reversal recorded there. Rest of that spec stands.
What: show the slug actually USED (after fallbacks/demotion) at every display site - footer, transcript, usage tables, preset browse + autocomplete, /inspect, model cards (shortModelName lives at packages/common-types/src/utils/modelNames.ts:14 per Deck; the footer strips elsewhere - find it). Save footer width by shrinking the Model: LABEL (glyph or no label). Re-check the footer length budget tests.
Owner question: which label replaces "Model:" in the footer to pay for the longer slug?
Recommendation: drop the label entirely - the linked slug is self-describing, and a glyph adds a symbol users must learn.
Source: docs/local/deck-findings-1205-pm.md section 4; docs/local/deck-free-tier-findings-1205.md item 6.
Acceptance: no display site shortens a slug; footer budget tests updated and green; label per her pick.
<!-- SECTION:DESCRIPTION:END -->
