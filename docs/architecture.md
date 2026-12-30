# Architecture Overview

Tzurot is a TypeScript monorepo (plus a Python voice service and a static Astro website) designed around explicit service boundaries, asynchronous job queues, local embeddings, and user-controlled provider routing.

For a deeper narrative map of flows and invariants, see the [System Model](reference/architecture/system-model.md). For historical design rationale, see [Architecture Decisions](reference/architecture/ARCHITECTURE_DECISIONS.md). For cache patterns and invalidation, see the [Caching Audit](reference/architecture/CACHING_AUDIT.md).

## System Diagram

```
+-------------+     +--------------+     +------------+
|  Discord    |---->|  Bot Client  |---->|    API     |
|   Users     |<----|   Service    |<----|  Gateway   |
+-------------+     +--------------+     +-----+------+
                                               |
                                               v
                                         +------------+
                                         |   Queue    |
                                         |  (Redis    |
                                         |  +BullMQ)  |
                                         +-----+------+
                                               |
                                               v
                    +--------------------------+--------------------------+
                    |                                                     |
                    v                                                     v
              +------------+                                       +------------+
              | AI Worker  |-------------------------------------->| PostgreSQL |
              |  Service   |                                       | (pgvector) |
              +-----+------+                                       +------------+
                    |
        +-----------+-----------+-----------+-----------+-----------+
        |           |           |           |           |           |
        v           v           v           v           v           v
  +----------+ +----------+ +----------+ +----------+ +--------+ +----------+
  |   Open   | |   Z.ai   | | Mistral  | |  Eleven  | | Voice  | |  Local   |
  |  Router  | |  Coding  | | (BYOK    | |  Labs    | | Engine | |Embeddings|
  | (hundreds| |   Plan   | | TTS+STT) | | (BYOK    | |(Python | |  (BGE,   |
  |of models)| |  (BYOK)  | |          | | TTS+STT) | |STT/TTS)| |  no API) |
  +----------+ +----------+ +----------+ +----------+ +--------+ +----------+
```

## Services

- **`services/bot-client/`** — Discord.js interface, slash commands, message context menus, webhooks, and voice attachment handling. Never accesses PostgreSQL directly.
- **`services/api-gateway/`** — Express HTTP API, request validation, BullMQ job dispatch, config resolution, and data-rights workflows.
- **`services/ai-worker/`** — LLM generation, memory retrieval, prompt assembly, voice synthesis dispatch, fact extraction, and diagnostic log recording.
- **`services/voice-engine/`** — Optional Python FastAPI service for self-hosted STT (NVIDIA Parakeet TDT) and TTS (Pocket TTS).
- **`services/website/`** — Static Astro site for [tzurot.org](https://tzurot.org) (landing page, documentation, and legal pages).

## Data Stores

- **PostgreSQL + `pgvector`** — Users, characters, personas, conversation history, memories, learned facts, encrypted BYOK API keys, and vector embeddings for semantic memory search.
- **Redis** — BullMQ queues and TTL caches with pub/sub invalidation.

## Integrations & Configuration

- **Chat providers (`CHAT_CAPABLE_PROVIDERS`)**:
  - **OpenRouter** — Hundreds of AI models, including a free tier for guest mode. Primary chat provider.
  - **Z.ai coding plan** — Supported as a user-supplied (BYOK) chat provider via `/settings apikey set`.
- **Voice providers**:
  - **Mistral** (BYOK) — Voxtral for STT and voice-cloning TTS. Primary BYOK voice provider.
  - **ElevenLabs** (BYOK) — TTS and STT. Alternate BYOK voice provider.
  - **Voice Engine** (self-hosted) — Python FastAPI service running NVIDIA Parakeet TDT (STT) and Pocket TTS (TTS). No external API needed; fallback for guest users and BYOK users when their provider fails.
- **Local embeddings (no API)** — `Xenova/bge-small-en-v1.5` (384-dimensional vectors) running inside `ai-worker`.
- **Provider attribution** — Transcripts and replies record which model or voice provider actually ran, making fallbacks visible to users and operators.
- **Five-tier settings** — Behaviour settings resolve across five tiers: admin default → character default → channel → user default → user-per-character override (see [Command Reference](commands.md)).
- **Alternate Discord-compatible origin** — `DISCORD_INSTANCE_ORIGIN` in `.env.example` allows pointing the bot at a Spacebar-compatible instance (optional and commented out by default).

## Project History

- **v2** (archived in `tzurot-legacy/`): JavaScript, DDD-style architecture, single AI provider. Vendor lock-in prompted the rewrite to v3 in 2025.
- **v3** (current): TypeScript microservices, vendor-flexible provider routing, BYOK-first design. Production deployment began in 2025-10.
