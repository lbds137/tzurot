# Contributing to Tzurot

Thank you for your interest in contributing to Tzurot. This guide covers the repository layout, local development setup, test tiers, and the checks that run before a change merges.

If you only want to run your own instance of the bot, start with the [Self-Hosting Guide](docs/self-hosting.md).

## Prerequisites

- **Node.js and pnpm:** see [Prerequisites in README.md](README.md#prerequisites) and `package.json` `engines` (the dependency-cruiser gate rejects Node 25; `corepack enable` activates the pinned pnpm version)
- **PostgreSQL 15+ with `pgvector`** and **Redis 7+** (for running the services and integration/component tests)

Install dependencies:

```bash
pnpm install
```

## Project Structure

- **`services/`** — Microservices
  - `bot-client/` — Discord bot interface (TypeScript)
  - `api-gateway/` — HTTP API and request routing (TypeScript)
  - `ai-worker/` — Background AI processing (TypeScript)
  - `voice-engine/` — Self-hosted STT/TTS service (Python FastAPI)
  - `website/` — Static site for [tzurot.org](https://tzurot.org): landing page + legal docs (Astro)
- **`packages/`** — Shared code
  - `common-types/` — TypeScript types, schemas, shared utilities
  - `cache-invalidation/` — Redis pub/sub cache invalidation services
  - `clients/` — Typed gateway API clients (generated from the route manifest)
  - `config-resolver/` — LLM/TTS/vision config cascade resolvers
  - `conversation-history/` — Conversation persistence + retention
  - `identity/` — User/personality loading and provisioning
  - `embeddings/` — Local embedding model (BGE-small-en-v1.5)
  - `test-factories/` — Shared mock-data factories
  - `test-utils/` — Shared test helpers and PGLite integration
  - `tooling/` — Ops CLI (`pnpm ops`) and codebase analysis
- **`prisma/`** — Database schema and migrations
- **`scripts/`** — One-off utilities: analysis, debug, data migrations, deployment helpers
- **`tzurot-legacy/`** — Archived v2 codebase (kept for migration reference)

## Development

```bash
# Start all services in development mode
pnpm dev

# Or start a single service
pnpm --filter @tzurot/bot-client dev
pnpm --filter @tzurot/api-gateway dev
pnpm --filter @tzurot/ai-worker dev

# Build, test, and verify
pnpm build            # Build all services and packages
pnpm test             # Run unit tests
pnpm test:component   # Run component tests
pnpm quality          # Run the full static quality gate (see package.json scripts.quality)
pnpm format           # Format code with Prettier
pnpm ops --help       # Ops CLI reference
```

For full environment-variable setup, database migrations, and slash-command registration, see the [Self-Hosting Guide](docs/self-hosting.md).

## Local Development

Local development requires PostgreSQL (with `pgvector`) and Redis. Create the two containers once (`docker run` takes the same flags):

```bash
podman run -d --name tzurot-postgres --restart=always -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=tzurot -e POSTGRES_DB=tzurot -e POSTGRES_PASSWORD=tzurot_dev_password \
  -v tzurot-postgres-data:/var/lib/postgresql/data \
  docker.io/pgvector/pgvector:pg15
podman run -d --name tzurot-redis --restart=always -p 127.0.0.1:6379:6379 \
  -v tzurot-redis-data:/data \
  docker.io/library/redis:7-alpine redis-server --appendonly yes
```

The ports bind to `127.0.0.1` so that Redis, which has no password, is not reachable from your network. The Postgres image must ship `pgvector`, because the first migration runs `CREATE EXTENSION IF NOT EXISTS vector`. The password matches `DATABASE_URL` in `.env.example`.

Rootless Podman does not restart containers after a reboot on its own. Run `systemctl --user enable podman-restart.service` to start every `--restart=always` container when your user session starts (or at boot if lingering is enabled).

Then start the containers and run the services:

```bash
podman start tzurot-redis tzurot-postgres   # no-op if they are already running
pnpm dev
```

### Running Tests

- **Unit tests** (`pnpm test`) need no external services.
- **Component tests** (`pnpm test:component`) need Redis (without it you get a clear "Test Redis is unreachable" error) and use in-process PGLite for the database.
- **Integration and contract tests** (`pnpm test:integration`) need Redis, and their real-Postgres suites also need a migrated `tzurot_integration_test` database (`tzurot_integration_<lane>_test` when running parallel checkouts). Provision the checkout's database once with `pnpm ops test:lane --provision` (see `vitest.integration.config.ts`). See [TESTING.md § Parallel checkouts](docs/reference/guides/TESTING.md#parallel-checkouts-test-lanes) for details.

## Workflow & Documentation

- **Pull requests:** Target `develop`. Keep commits focused and formatted with Conventional Commits (`type(scope): subject`). The repository uses a rebase-only merge workflow (no squash or merge commits).
- **Documentation index:** [docs/README.md](docs/README.md)
- **Architecture overview:** [docs/architecture.md](docs/architecture.md) and [docs/reference/architecture/system-model.md](docs/reference/architecture/system-model.md)
- **Testing guide:** [docs/reference/guides/TESTING.md](docs/reference/guides/TESTING.md)
- **Ops CLI reference:** [docs/reference/tooling/OPS_CLI_REFERENCE.md](docs/reference/tooling/OPS_CLI_REFERENCE.md)
- **Contributor / AI-agent conventions:** [CLAUDE.md](CLAUDE.md)
- **Security issues:** See [SECURITY.md](SECURITY.md) — do not open a public issue for vulnerabilities.
