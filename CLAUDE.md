# Tzurot v3

@~/.claude/CLAUDE.md

Discord bot with AI personas. TypeScript monorepo on Railway.

> **Session Start**: the session-start hook already injects [CURRENT.md](CURRENT.md) — do NOT Read it again (a second load costs ~10k tokens on every later call) → follow `.claude/rules/06-backlog.md` § Starting a Session → Continue or pull next task

## Commands

```bash
pnpm dev              # Start all services
pnpm test             # Run unit tests
pnpm test:component   # Run component tests (after command structure changes)
pnpm test:integration # Run integration + contract tiers (*.contract.test.ts lives here, NOT in pnpm test)
pnpm quality          # the full static gate — composition in package.json scripts.quality (synced to CI by guard:gate-parity)
pnpm ops db:migrate --env dev  # Run migrations
```

## Project Structure

```
services/
├── bot-client/         # Discord interface (NO Prisma access)
├── api-gateway/        # HTTP API + BullMQ
├── ai-worker/          # AI processing + memory
└── voice-engine/       # Python FastAPI STT/TTS service
packages/
├── common-types/       # Shared types
├── embeddings/         # Local embedding model
├── test-utils/         # Shared test helpers + PGLite
├── tooling/            # Ops CLI (pnpm ops)
└── ...                 # +6 more: cache-invalidation, clients, config-resolver,
                        #   conversation-history, identity, test-factories
prisma/                 # Database schema
```

## Key Rules

Rules load from `.claude/rules/` — all at startup except the `paths:`-scoped ones (01-architecture, 02-code-standards, 03-database, 04-discord, 07-documentation, 08-tooling-internals), which load on touching matching paths:

- **00-critical.md** - Security, git safety, testing
- **01-architecture.md** - Service boundaries (bot-client never uses Prisma), BullMQ patterns, observability
- **02-code-standards.md** - ESLint limits, TypeScript, testing patterns
- **03-database.md** - Prisma, pgvector, caching
- **04-discord.md** - 3-second deferral, slash commands, component routing, shared utilities
- **05-tooling.md** - CLI reference, commit standards
- **06-backlog.md** - Backlog structure and session workflow
- **07-documentation.md** - Doc placement, naming, lifecycle (read it before creating a doc: placement and naming are decided before the first Write)
- **08-tooling-internals.md** - Xray, mutation/test-audit/CPD ratchets, guards + probes, backlog lint, model-call routing, process-residue
- **09-interaction-style.md** - Session interaction style (don't suggest stopping)
- **10-working-posture.md** - How to drive a session (momentum, freshness-checks, dispositions)

## Git Workflow

**REBASE-ONLY. NO SQUASH. NO MERGE COMMITS.**

```bash
gh pr create --base develop --title "feat: description" --assignee @me
gh pr merge <number> --rebase --delete-branch  # Feature PRs only, when truly ready (00-critical § Merge Approval)
gh pr merge <number> --rebase                  # Release PRs (develop → main) — NEVER delete develop
```

## Post-Mortems

> **Entry criteria**: Only catastrophic, AI-specific behavioral failures that cause unrecoverable loss of code, data, or context. All other bugs go to PROJECT_POSTMORTEMS.md.

| Date       | Incident                       | Rule                                               |
| ---------- | ------------------------------ | -------------------------------------------------- |
| 2026-08-07 | develop DELETED by auto-delete | guard:repo-settings — the flag isn't the only path |
| 2026-03-09 | Near-delete of develop branch  | Never --delete-branch on long-lived branches       |
| 2026-02-03 | Context settings not cascading | Trace full runtime flow                            |
| 2026-01-30 | Gitignored data/ deleted       | Never rm -rf without okay                          |
| 2026-01-30 | Work reverted without consent  | Never abandon without asking                       |
| 2026-01-24 | execSync with string commands  | Use execFileSync with arrays                       |

**Full details**: [docs/incidents/PROJECT_POSTMORTEMS.md](docs/incidents/PROJECT_POSTMORTEMS.md)

## Compaction Instructions

When compacting context, preserve:

- **Any finished-but-undelivered user-facing report** — and deliver it in the FIRST post-compaction reply, before any tool calls (priority 0 in the recovery order below; the owner twice asked "what do you need from me?" because a completed unit's report died at the boundary)
- **Do not reproduce invoked skill bodies in the summary — reference them by name** (each is re-invokable on demand; replayed bodies were the largest post-compaction context term, ~145k chars of duplication in one measured session)
- List of all modified files in this session
- Current task state and any blockers
- Test commands that were run and their results
- **Session settings the user changed** (reasoning effort level, permission mode) — post-compaction sessions have twice re-suggested settings that were already active. The env block's MODEL line goes stale after an in-session `/model` switch — verify the driver model via the session JSONL's per-message `.message.model` field before asserting it (misread twice from the stale env block)
- **Open promises and asks**: anything announced as "I'll do X later," any unanswered question posed to the user, any user question not yet answered
- **A verification that has survived two compaction boundaries unresolved** — answer it in that turn or file it as a tracker task; a premise carried through three summaries reads as settled, and nothing later re-opens it
- **The work-stack pointer**: the interrupted task and its resume point when a side-quest (prod bug, review round) preempted the main line
- **Manual-test / smoke-checklist state**: which items the user has executed and their results (also written to CURRENT.md per `/tzurot-testing` — the file is the source of truth)
- **Live `Monitor` task ids for open PRs**: they cannot be looked up afterwards (`TaskList` does not enumerate background monitors), and losing one re-stacks watchers on the next push — see `05-tooling.md` § PR Monitoring
- Re-read `.claude/rules/` files after compaction
- **Read-state does not survive compaction**: Edit/Write requires a fresh Read of any file post-compaction — and auto-loaded content (rules, CLAUDE.md, CURRENT.md, backlog injections) never counts as Read for editing purposes; Read the file first or the edit is rejected

**Recovery mechanism**: exact pre-compaction context (verbatim quotes, tool output, decisions) is recoverable by grepping the session JSONL under `~/.claude/projects/<project-slug>/` (the slug derives from the checkout path — `ls ~/.claude/projects/` to find it) — use it before re-deriving or guessing at lost state. When something specific feels missing post-compaction, actively recover in this order: (0) undelivered user-facing reports — deliver before anything else; (1) session settings (effort level, permission mode) — don't re-suggest what was active, and verify the driver model from the JSONL, not the env block; (2) open promises/asks — grep for "I'll" / the user's unanswered questions; (3) the work-stack pointer (interrupted task + resume point); (4) manual-test/smoke results not yet in CURRENT.md.
