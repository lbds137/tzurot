---
id: TASK-1648
title: 'Mistral free budget cliff: pin visible voice fallback + scope TTS eval'
status: To Do
assignee: []
created_date: '2026-12-03T23:23:26Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1625000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Mistral ends its free API budget on 2027-01-01 (per the Mistral email to Lila; filed from the Deck relay, Lila 12-03). After that, Mistral Free accounts include no API usage, only Vibe; pay-as-you-go accounts get billed from the first call. Impact on Tzurot: BYOK Mistral keys (Voxtral TTS + STT; ai-worker sttProvider.ts / MistralTtsProvider) start costing money, the owner key included. A key on a Free account without pay-as-you-go presumably starts failing.

What:
1. Pin the visible fallback path: a Mistral billing/quota refusal (401/402/429 shape) must take the visible fallback path, not the silent self-hosted fallback that hid the earlier STT bug. Add a test with the error shapes Mistral actually returns - take them from the Mistral docs or a live probe, and cite which.
2. Scope a TTS provider evaluation (quality, censorship/refusal rate, price per minute, voice cloning) with STT kept as is; use seyag:eval to pre-register the question, arms, sample, metrics and decision rule before anything runs.
3. Runtime evidence before any eval claim: grep prod logs for Mistral TTS refusals or empty audio and count them. Owner take on record: STT works great, TTS is meh and randomly gets censored.

Trigger: cost exposure starts 2027-01-01. Slots after the December stability work and TASK-1643; promotes early only if measured Mistral spend turns out material. Promote when: stability work + TASK-1643 land, or measured spend is material.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Billing/quota refusal (401/402/429 shape from Mistral docs or a live probe) takes the visible fallback path, with a test pinning it
- [ ] #2 TTS provider eval scoped with seyag:eval pre-registration; STT unchanged
- [ ] #3 Prod-log count of Mistral TTS refusals or empty audio recorded before any eval claim
<!-- AC:END -->
