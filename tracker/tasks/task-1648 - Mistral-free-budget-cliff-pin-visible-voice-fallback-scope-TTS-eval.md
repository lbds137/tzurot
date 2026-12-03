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

Lila update 2026-12-03 (via Deck, folded same day):
(a) Grounding doc: tracker/docs/doc-20, section "Fish Audio hosted API as a BYOK TTS candidate (Lila 2026-11-20)". Her three-part bar for a TTS candidate: better quality than Mistral, cheaper than ElevenLabs, less censored than Mistral. The known refusal signal for AC 3 is Mistral code 1920 guardrail_violation (doc-20, observed in prod 2026-05-13) - count those, plus empty audio.
(b) Eval arms: Fish Audio hosted API first; Mistral as the baseline; ElevenLabs as quality reference and price comparison only (ruled out on price in May 2026, not reopening; the new question is only whether on-demand use changes the math). Re-check the other doc-20 names (Cartesia, PlayHT, Resemble) in a dated research scan - the market has moved since May.
(c) Cost by usage pattern (AC 4): from prod, count per-month TTS characters under the current on-demand pattern (last 30-90 days). For comparison, also price the spring every-message month (about $300 on ElevenLabs, per owner recall). Price both volumes for each arm at current published rates, fetched and dated (subscription tier vs pay-as-you-go). Output: a small provider x usage-pattern -> $/month table. Measured volume outranks the per-character list price.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Billing/quota refusal (401/402/429 shape from Mistral docs or a live probe) takes the visible fallback path, with a test pinning it
- [ ] #2 TTS provider eval scoped with seyag:eval pre-registration; STT unchanged
- [ ] #3 Prod-log count recorded before any eval claim: Mistral code 1920 guardrail_violation events plus empty audio
- [ ] #4 Cost-by-usage table: measured monthly TTS character volumes (on-demand last 30-90 days + the spring every-message month) priced per arm at current dated published rates - provider x usage pattern -> $/month
<!-- AC:END -->
