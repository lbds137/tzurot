# Tzurot v3 Documentation

This directory contains project documentation for using, hosting, and developing Tzurot.

## By Reader

- **Use the bot:** [Getting Started](guides/getting-started.md) · [Command Reference](commands.md)
- **Host the bot:** [Self-Hosting Guide](self-hosting.md) · [Railway Operations Guide](reference/deployment/RAILWAY_OPERATIONS.md)
- **Understand or change the code:** [Contributing](../CONTRIBUTING.md) · [Architecture](architecture.md) · [Testing Guide](reference/guides/TESTING.md) · [Security Policy](../SECURITY.md)

## Documentation Structure

### [reference/](reference/)

**What currently exists** - The source of truth for implemented systems.

| Subdirectory    | Contents                                                  |
| --------------- | --------------------------------------------------------- |
| `architecture/` | Design decisions, system architecture, technical patterns |
| `caching/`      | Cache patterns, pub/sub invalidation                      |
| `database/`     | Prisma drift issues, schema documentation                 |
| `deployment/`   | Railway deployment guides, environment setup              |
| `features/`     | Feature-specific documentation                            |
| `guides/`       | Developer how-tos, testing guides                         |
| `operations/`   | Runbooks, backup procedures, maintenance                  |
| `standards/`    | Coding patterns, folder structure, UX conventions         |
| `templates/`    | Reusable document templates                               |
| `testing/`      | Test procedures and checklists                            |
| `tooling/`      | OPS CLI reference, tooling docs                           |

Root-level reference files: `DOCUMENTATION_PHILOSOPHY.md` (full rationale and decision flowchart), `STATIC_ANALYSIS.md` (dependency-cruiser, knip, cpd), `GITHUB_CLI_REFERENCE.md`, `RAILWAY_CLI_REFERENCE.md`, `REASONING_MODEL_FORMATS.md` (LLM reasoning output formats), `v2-patterns-reference.md` (legacy v2 patterns), `audit-enforcement.md` (audit-tool registry criteria + layers), `CPD_CAMPAIGN_AUDIT.md` (CPD campaign close-out audit)

**Key docs:**

- `reference/architecture/ARCHITECTURE_DECISIONS.md` - Core architectural choices
- [`model-selection-pipeline.md`](reference/architecture/model-selection-pipeline.md) - How a request resolves to a model, key, and provider
- `reference/deployment/RAILWAY_OPERATIONS.md` - Primary deployment and operations guide
- `reference/standards/FOLDER_STRUCTURE.md` - File organization standards

**Operations runbooks:**

- [`ENCRYPTION_KEY_ROTATION.md`](reference/operations/ENCRYPTION_KEY_ROTATION.md) - Rotating the BYOK API-key encryption key
- [`PRISMA_PGVECTOR_REFERENCE.md`](reference/operations/PRISMA_PGVECTOR_REFERENCE.md) - Prisma + pgvector operations reference
- [`REDIS_MAINTENANCE.md`](reference/operations/REDIS_MAINTENANCE.md) - Redis health maintenance procedures

**Database:**

- [`PRISMA_DRIFT_ISSUES.md`](reference/database/PRISMA_DRIFT_ISSUES.md) - Intentional schema/Prisma divergences (do NOT apply the drops Prisma generates)
- [`MANUAL_DATA_MIGRATIONS.md`](reference/database/MANUAL_DATA_MIGRATIONS.md) - One-time SQL data migrations applied outside Prisma

**Caching:**

- [`PUBSUB_INVALIDATION_GUIDE.md`](reference/caching/PUBSUB_INVALIDATION_GUIDE.md) - Creating a new cache with pub/sub invalidation
- [`cache-duration-rationale.md`](reference/caching/cache-duration-rationale.md) - Why each cache has its TTL and memory bound

**Standards:**

- [`DATABASE_COLUMN_GUIDELINES.md`](reference/standards/DATABASE_COLUMN_GUIDELINES.md) - JSONB vs typed columns decision guide
- [`CONTEXT_AWARE_FIELDS.md`](reference/standards/CONTEXT_AWARE_FIELDS.md) - Context-aware field pattern
- [`INTERACTION_PATTERNS.md`](reference/standards/INTERACTION_PATTERNS.md) - Discord interaction state patterns

**Features, templates, and testing:**

- [`CHANNEL_ACTIVATION.md`](reference/features/CHANNEL_ACTIVATION.md) - Channel activation feature
- [`release-notifications.md`](reference/features/release-notifications.md) - Discord release-notification posting (what parses the Conventional Changelog release notes)
- [`MIGRATION_TEMPLATE.md`](reference/templates/MIGRATION_TEMPLATE.md) - Template for multi-phase migration plans
- [`BYOK_MANUAL_TESTING.md`](reference/testing/BYOK_MANUAL_TESTING.md) - BYOK manual testing guide
- [`MEMORY_EVAL.md`](reference/testing/MEMORY_EVAL.md) - Memory-retrieval eval harness (the memory design's phase gates)

> Local development setup lives in [`CONTRIBUTING.md`](../CONTRIBUTING.md#local-development); hosting setup lives in the [Self-Hosting Guide](self-hosting.md).

### [proposals/](proposals/)

**What we want to build** - Plans and ideas for future work.

| Subdirectory | Contents                |
| ------------ | ----------------------- |
| `backlog/`   | Ideas not yet scheduled |

**Backlog proposals (selected):**

- `proposals/backlog/GIT_HOOK_IMPROVEMENTS.md` - Git hook enhancements (Phase 2 complete)
- `proposals/backlog/MEMORY_MANAGEMENT_COMMANDS.md` - Memory management (Phase 1-2 complete)
- `proposals/backlog/multi-personality-support.md` - Multi-personality channels
- [`database-backup-strategy.md`](proposals/backlog/database-backup-strategy.md) - Postgres backup posture beyond Railway's native backups (un-started)
- `doc-8` - Future memory architecture (OpenMemory distillation lives there)
- `proposals/backlog/chatterbox-tts-evaluation.md` - TTS model evaluation

### [incidents/](incidents/)

**What went wrong** - Post-mortems and lessons learned.

- `incidents/PROJECT_POSTMORTEMS.md` - All v3 development post-mortems

### [research/](research/)

**Distilled insights** - AI consultation notes in TL;DR format.

- `research/README.md` - Research notes archive

### [steam-deck/](steam-deck/)

**Dev environment** - Steam Deck development setup.

- `steam-deck/SSH_SETUP.md` - SSH configuration for Git
- `steam-deck/VOICE_ENGINE_PYTHON.md` - Running voice-engine Python tests via distrobox

---

## Quick Links

**Starting Development:**

1. [Self-Hosting Guide](self-hosting.md) — Nothing to a character replying in Discord
2. [Contributing](../CONTRIBUTING.md) — Repository layout, local containers, and test tiers
3. [Architecture Overview](architecture.md) — Services, data stores, and integrations
4. [Operations Guide](reference/deployment/RAILWAY_OPERATIONS.md)

**Understanding the System:**

1. Memory System Overhaul theme (`doc-8`)
2. Database schema — [`prisma/schema.prisma`](../prisma/schema.prisma) is the source of truth (every optional column carries a `///` null-semantics comment)
3. [Model Selection Pipeline](reference/architecture/model-selection-pipeline.md)

**Planning Work:**

1. OpenMemory Migration (distilled into the memory theme) (`doc-8`)
2. [Multi-Personality Support](proposals/backlog/multi-personality-support.md)

---

## Root-Level Documentation

These docs remain in the project root for visibility:

- `README.md` - Project overview and entry points
- `CONTRIBUTING.md` - Repository layout, local setup, and test tiers
- `SECURITY.md` - Security vulnerability reporting policy
- `CLAUDE.md` - Claude Code instructions
- `CURRENT.md` - Current work status and session context

**Version History:** See [GitHub Releases](https://github.com/lbds137/tzurot/releases)
