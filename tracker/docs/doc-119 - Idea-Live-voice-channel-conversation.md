---
id: doc-119
title: 'Idea: Live voice channel conversation'
type: other
created_date: '2026-12-19T17:42:31Z'
---

_Owner 2026-12-19: "cool as a concept", unsure how valuable it is as a feature. Back burner, no work scheduled._

## The idea

Characters join a Discord voice channel and hold a live conversation with people, and with each other. Today voice is attachment-based only (voice messages in, TTS clips out); nothing in the repo opens a Discord voice connection (doc-109 has the search).

## Why it is parked

- **Latency (owner's assessment, not measured here):** the self-hosted voice path is too slow for live talk. Mistral's is probably fast enough.
- **Guardrails:** Mistral's voice models block some adult content, which a live call could not hide (task-1258 plans to measure the refusal rate).
- **Value:** unproven as a feature.

**Promote when:** the owner asks for it, or a voice engine lands that is both fast enough for live talk and not guardrailed (task-1258 and doc-94 track the candidates).

## Prior art

- **TomoriBot** (https://github.com/Bredrumb/TomoriBot, TypeScript, AGPL-3.0): `/voice join`, several humans and several bots in one call; its readme says it can interrupt, stay silent and start talking on its own. A demo post (https://www.reddit.com/r/SillyTavernAI/comments/1yop998/) shows two characters arguing. The author's figures, not verified: about 1.5 s median end to end with everything local on one 16 GB GPU (Gemma 4 12B Q4_0 with MTP, Irodori-TTS-v5-Small, kotoba-whisper-v2.0-faster int8). That demo is in Japanese; check English quality separately.
- **Turn detection:** `docs/research/ten-turn-detection.md`.

## Licensing

This repo is MIT. Using TomoriBot's code, rather than its ideas, would mean moving to AGPL-3.0. The owner is open to that (2026-12-19: MIT is a default, not a constraint); confirm the change with the owner before it lands.

**Order:** doc-115 (moving the project-agnostic tooling to Seyag) finishes before any license change.
