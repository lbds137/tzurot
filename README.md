# Tzurot

[![codecov](https://codecov.io/gh/lbds137/tzurot/branch/develop/graph/badge.svg)](https://codecov.io/gh/lbds137/tzurot)
[![CI](https://github.com/lbds137/tzurot/workflows/CI/badge.svg)](https://github.com/lbds137/tzurot/actions)

Tzurot is a Discord bot that runs AI characters. Each character has its own name, avatar, personality and voice, and remembers past conversations. You run it on your own machine or server.

[Website](https://tzurot.org) · [Terms](https://tzurot.org/terms) · [Privacy](https://tzurot.org/privacy)

**This repository is the source code, not an invitation to a hosted bot.**
Conversations are for adults: the bot asks people to confirm that they are 18 or older.

- **Run your own:** [Self-Hosting Guide](docs/self-hosting.md)
- **Use a bot that is already in your server:** [Getting Started](docs/guides/getting-started.md) and the [Command Reference](docs/commands.md)
- **Change the code:** [Contributing](CONTRIBUTING.md)

## What it does

- **Characters:** create, edit, import and export them in Discord. Organize them with tags and personal or global `@mention` aliases. Talk to one by mentioning it, replying to it, or giving it a channel. Several can share a channel, and a burst of messages while one is replying gets a single reply to the newest message.
- **Memory:** characters recall earlier conversations and learned facts. You can browse, search, correct and delete what they remember, or switch memory off with privacy modes (Fresh, Off the record, Incognito). Edits and deletes in Discord carry into history and memory.
- **More than text:** characters take in images, stickers, custom emoji, link previews, voice messages and attached audio.
- **Voice:** spoken replies and voice transcription through Mistral (BYOK), ElevenLabs (BYOK TTS and STT), or a voice service you host yourself. Attribution shows which provider actually ran.
- **Your choice of model:** hundreds of models via OpenRouter, or a Z.ai coding plan (BYOK). Each user can add their own API key via `/settings apikey`; you can also offer free models and self-hosted voice to people without one. Behaviour settings resolve across five tiers (admin default, character, channel, user default, user-per-character).
- **Your data:** every user can export or delete their account data via `/settings data export` and `/settings data delete`, per the [Privacy Policy](https://tzurot.org/privacy).
- **Releases & diagnostics:** opt-out DM announcements for new releases (`/notifications`), and `/inspect` for checking memory retrieval, prompt assembly and response details.

## Run your own

### Prerequisites

- Node.js 24
- pnpm 10+
- PostgreSQL 15 or later with pgvector, and Redis 7 or later
- A Discord bot token
- An OpenRouter API key, to answer people who have not added their own

The bot's messages, and whatever is sent to a model or cloud voice provider, leave your machine. The database, the memory search and the optional voice service stay on it. Paid models and cloud voice are billed by their providers.

For step-by-step setup (Discord intents, environment variables, migrations, slash-command registration, health checks and optional self-hosted voice), see the **[Self-Hosting Guide](docs/self-hosting.md)**.

## Commands

### Slash Commands

Tzurot is fully managed via Discord slash commands. For the complete reference (every subcommand, every argument), see the **[Command Reference](docs/commands.md)**.

- **`/character`** — Create, edit, browse, import/export AI characters; chat with them; manage per-character config + voice cloning enrollment; the **Edit Character** message context menu opens a reply's character for editing
- **`/chat`** + **`/chime-in`** + **`/random`** — Chat one-on-one with a character (the **Edit Response** message context menu rewrites one of its replies, history and memory included; **Reroll** regenerates the latest one in place); have a character (or every character carrying a tag) chime in on the recent conversation (also via the **Chime In** message context menu on a character's reply); chat with a random character or have one read the room
- **`/persona`** — User personas, defaults, per-character overrides
- **`/voice`** — TTS/STT provider config, cloned-voice library, per-character resolved-state dashboard (`/voice view`); the **Transcribe Voice Message** message context menu transcribes any voice message on demand (including in DMs when user-installed)
- **`/preset`** + **`/channel`** — Custom LLM presets, channel auto-response activation
- **`/models`** — Browse and inspect available AI models (capabilities, context window, pricing)
- **`/memory`** + **`/history`** — Long-term memory browse/search/prune, learned facts, conversation history management, privacy modes (Fresh, Off the record, Incognito)
- **`/settings`** — Timezone, BYOK API keys, per-character preset overrides, global default settings dashboard, data export/delete
- **`/notifications`** — Release-notes DM preferences (enable/disable, severity level, DM cleanup)
- **`/feedback`** — Send feedback to the developer from inside Discord
- **`/inspect`** + **`/help`** — Diagnostic log browser showing memory retrieval, token budget, prompt assembly and response details (also reachable from any exchange via the **Inspect Message** and **View Reasoning** message context menus); list all available commands
- **`/admin`** + **`/deny`** — Owner-only monitoring, maintenance, denial management

## Documentation

- **Use it:** [Getting Started](docs/guides/getting-started.md) · [Command Reference](docs/commands.md)
- **Host it:** [Self-Hosting Guide](docs/self-hosting.md) · [Railway Operations Guide](docs/reference/deployment/RAILWAY_OPERATIONS.md)
- **Change it:** [Contributing](CONTRIBUTING.md) · [Architecture](docs/architecture.md) · [Documentation Index](docs/README.md) · [Security Policy](SECURITY.md)

Planned work and shipped changes are tracked in [GitHub Releases](https://github.com/lbds137/tzurot/releases) and [GitHub Issues](https://github.com/lbds137/tzurot/issues).

## AI-assisted development

Development of Tzurot is AI-assisted, using several AI models from multiple providers, openly labeled as such in commit trailers and PR descriptions. Code changes land by pull request after an independent AI review, the automated test suite and CI; the maintainer decides product and design questions.

## License

MIT License — See [LICENSE](LICENSE) file for details

## Maintainer

Single-developer project by Vladlena Costescu
