# Ops CLI Full Reference

This document provides the complete command reference for `pnpm ops`. For quick patterns and the audit-enforcement contract, see [`docs/reference/audit-enforcement.md`](../audit-enforcement.md) and [`.claude/rules/05-tooling.md`](../../../.claude/rules/05-tooling.md).

## Database Commands

| Command                               | Description                                                               |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `pnpm ops db:status --env <env>`      | Show migration status (applied, pending)                                  |
| `pnpm ops db:migrate --env <env>`     | Run pending migrations (interactive)                                      |
| `pnpm ops db:migrate --dry-run`       | Preview without applying                                                  |
| `pnpm ops db:deploy --env <env>`      | Deploy migrations (non-interactive, CI)                                   |
| `pnpm ops db:check-drift --env <env>` | Check schema vs database drift                                            |
| `pnpm ops db:fix-drift <migrations>`  | Fix migration drift issues                                                |
| `pnpm ops db:inspect --env <env>`     | Inspect database state (only form with row counts: `n_live_tup` estimate) |
| `pnpm ops db:inspect --table <name>`  | Inspect specific table (columns + indexes only, no row count)             |
| `pnpm ops db:inspect --indexes`       | Show only indexes                                                         |
| `pnpm ops db:safe-migrate`            | Create migration with validation                                          |
| `pnpm ops db:check-safety`            | Check for dangerous patterns                                              |

**Environment options:** `local` (default), `dev`, `prod`

**Common options:**

- `--migrations-path <path>` - Custom migrations directory
- `--force` - Skip confirmation for production
- `--name <n>` - Migration name for `db:safe-migrate`; REQUIRED in non-TTY environments (AI assistants, CI)
- `--verbose` - Show detailed output

## Run Command

Run any command with Railway DATABASE_URL injected:

```bash
pnpm ops run --env <env> <command> [args...]
```

| Command                                                                                                                                        | Description                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `pnpm ops run --env dev tsx scripts/my-script.ts`                                                                                              | Run script with dev DATABASE_URL      |
| `pnpm ops run --env prod npx prisma studio`                                                                                                    | Open Prisma Studio against prod       |
| `pnpm ops run --env dev --force <cmd>`                                                                                                         | Skip confirmation for prod ops        |
| `pnpm ops run --env prod -- tsx script.ts --dry-run`                                                                                           | Wrapped command carries its own flags |
| `pnpm ops run --env dev --with ZAI_CODING_API_KEY -- tsx services/ai-worker/src/scripts/digestDryRun.ts --persona <uuid> --personality <slug>` | Also inject a named Railway variable  |

**Wrapped-command flags need the `--` separator**: cac rejects any bare dash-flag in the command part (`--dry-run`, even `-c`) with an unknown-option error — that error is deliberate (silently stripping a `--dry-run` would run a destructive script for real). Everything after `--` passes through to the wrapped command untouched.

**`--with NAME[,NAME]` injects extra Railway variables**: it reads each named variable from the Railway environment's SHARED (project) tier (not a service's own variables) and injects it into the wrapped command's environment alongside `DATABASE_URL`. Values are never printed — only the injected variable NAMES are echoed (`injected: DATABASE_URL, ...`). Requires `--env dev` or `--env prod` (there is no Railway environment to read from for `--env local`), and needs `TZUROT_RAILWAY_API_TOKEN_DEV` / `TZUROT_RAILWAY_API_TOKEN_PROD` set in the local `.env` — that is what the variable read authenticates with.

**When to use:** One-off scripts that need database access without adding dedicated ops commands.

## Deploy Commands

Railway deployment helpers (full procedure: `/tzurot-deployment`):

| Command                                                                     | Description                                                                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `pnpm ops deploy:setup-vars --env dev`                                      | Set up Railway environment variables from `.env`                                                              |
| `pnpm ops deploy:setup-vars --env dev --dry-run`                            | Preview the variable set without writing to Railway                                                           |
| `pnpm ops deploy:var-delete --env dev --service bot-client --name SOME_KEY` | Delete a Railway variable via the public API (the CLI cannot)                                                 |
| `pnpm ops deploy:var-delete --env prod --shared --name SOME_KEY --dry-run`  | Preview a shared (project-level) variable deletion                                                            |
| `pnpm ops deploy:redeploy --env dev --service api-gateway --yes`            | Redeploy one Railway service by reusing its current image                                                     |
| `pnpm ops deploy:redeploy --env prod --service api-gateway --dry-run`       | Preview a single-service redeploy (checks the API token is set; reads railway status; no API call)            |
| `pnpm ops deploy:watch-check --env dev`                                     | Verify Railway watch patterns cover the Dockerfile and every `COPY` source (default service `tzurot-website`) |

`deploy:watch-check` reads the local checkout, so run it from the branch about to deploy, synced with its remote (`develop` for `dev`; `develop` before the release PR merges for the prod preflight); it refuses uncommitted image inputs, and `--env prod` requires `HEAD` to match `origin/develop` or `origin/main`.

## Dev Workflow Commands

Focused (changed-packages-only) task runs plus the standalone dev audits:

| Command                             | Description                                                                                                                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops dev:focus <task>`         | Run a turbo task only on packages with changes                                                                                                                                           |
| `pnpm ops dev:lint`                 | Lint only changed packages                                                                                                                                                               |
| `pnpm ops dev:test`                 | Test only changed packages                                                                                                                                                               |
| `pnpm ops dev:typecheck`            | Typecheck only changed packages                                                                                                                                                          |
| `pnpm ops dev:test-summary`         | Run tests and print a clean summary                                                                                                                                                      |
| `pnpm ops dev:update-deps`          | Update all dependencies to latest versions                                                                                                                                               |
| `pnpm ops dev:dead-files`           | Find production files referenced only by their own tests                                                                                                                                 |
| `pnpm ops dev:deferred-refs`        | Surface tracker tasks referencing the given (or staged) files — never fails; `--compact` (what the hooks pass) prints one line per file with the count and up to two ids                 |
| `pnpm ops dev:schema-audit`         | Audit Prisma optional columns for fake-optionality                                                                                                                                       |
| `pnpm ops dev:stale-debug`          | Audit for `debug`-typed commits whose scaffolding survives at HEAD                                                                                                                       |
| `pnpm ops dev:eval-cosine [a] [b]`  | Score cosine similarity for string pairs (positional, `--file <path>`, or `--stdin`) against `FACT_EQUIVALENCE_THRESHOLD` (`--threshold <n>`, `--json`)                                  |
| `pnpm ops lint:complexity-report`   | Report files/functions approaching the ESLint complexity limits                                                                                                                          |
| `pnpm ops commands:audit`           | Slash-command surface inventory + consistency audit (CI runs it with `--summary`)                                                                                                        |
| `pnpm ops worktree:transfer <path>` | Apply a worker worktree's staged diff into the main tree, verify it byte-for-byte, then remove the worktree and its throwaway branch                                                     |
| `pnpm ops unit:closeout <task-id>`  | Close a tracker task, commit + push the tracker file to develop, and print the now.md/CURRENT.md lines that still need judgment (`--pr <n>`, `--sha <sha>`; optional `--trailer <line>`) |
| `pnpm ops tracker:commit`           | Commit + push dirty tracker and board files (`backlog/**`, `planning/**`, `CURRENT.md`) to develop from any checkout (`--subject <text>`; optional `--trailer <line>`)                   |

## Backlog Commands

| Command                   | Description                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops backlog`        | Lint the backlog surfaces: `now.md` caps, `queue.md` doc refs, tracker integrity                                                                      |
| `pnpm ops backlog:digest` | Session-start briefing from the tracker store (28-day trend, fired triggers, per-area counts, owner queue, half-finished epics, oldest 20, newest 10) |

`pnpm ops backlog` is wired into `pnpm quality` and the CI lint job (via the `pnpm backlog:lint` shortcut); `backlog:digest` is informational and never gates.

## Cadence Commands

The periodic-maintenance ledger, `planning/cadence-ledger.json`: every recurring process pass (doc audit, memory prune, economy pass, session mining, arch audit, usage audit, ratchet tightening) with its cadence and last run. It is a nag, not a gate — the session-start hook prints the overdue rows.

| Command                                            | Description                                                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops cadence:status`                          | Every pass with cadence, last run, days since, and state (`ok`, `OVERDUE Nd`, or `never recorded`); exits 0 whatever is overdue |
| `pnpm ops cadence:status --overdue-only`           | Only the overdue rows, and nothing at all when none are overdue (the session-start hook's form)                                 |
| `pnpm ops cadence:mark <name> [--date YYYY-MM-DD]` | Stamp a pass as run (default: today's local date); commit the ledger to develop afterwards                                      |

## Memory Commands

Commands for analyzing and managing pgvector memories:

| Command                                                                                                                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops memory:analyze --env dev`                                                                                       | Analyze duplicate memories                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pnpm ops memory:analyze --verbose`                                                                                       | Show detailed breakdown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pnpm ops memory:backfill --env dev`                                                                                      | Backfill LTM from `conversation_history` for a date range; a pair with a deletion record in `sync_tombstones` is left out (never re-written); a pair older than the 30-day record window with no row is refused unless `--restore-missing` (narrow `--from`, or pass it to write them); `--restore-missing`: also write missing memories that may have been deleted longer ago than the deletion records are kept (30 days); a memory with a record is never written                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pnpm ops memory:backfill-thinking --env dev`                                                                             | Backfill `memories.thinking_content` from `conversation_history`; the write deliberately leaves `updated_at` alone, so db-sync does not carry backfilled values; each environment runs its own backfill (dry run first; prod needs `--force` or confirmation)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pnpm ops memory:import-conversation --env dev --file <path> --personality <slug>`                                        | Dry run: validate an exported conversation (JSON array of `{role,text,timestamp}`, strictly alternating) and report pair count, date range and already-imported count; writes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm ops memory:import-conversation --env dev --file <path> --personality <slug> --apply`                                | Import each user/assistant pair as a memory on the bot owner's default persona (`created_at` = prompt time, `source_system` `external-import`); idempotent for the same unedited file (a re-run writes nothing), but ids derive from each pair's position and prompt time, so an edited file that inserts or removes turns before the end writes new rows for the shifted tail; a text-only edit to a turn at the same position and timestamp is not picked up (the id is unchanged, so the insert is skipped) and `--verify` reports it as a content mismatch; a pair with a deletion record is left out; an edited file or a rerun after an interrupted import needs `--restore-missing` (refused otherwise, before any write); `--restore-missing`: also write missing memories that may have been deleted longer ago than the deletion records are kept (30 days); a memory with a record is never written; prod asks for confirmation unless `--force`; output carries counts and pair indexes only, never turn text |
| `pnpm ops memory:import-conversation --env dev --file <path> --personality <slug> --verify`                               | Read-only check (combinable with `--apply`): count with no extras, content byte-for-byte, `created_at` to the ms, personality/persona target; a pair with a deletion record is expected to be absent and is counted as `Deleted earlier, not expected`; exits 1 on any FAIL (after an edit that shifted pairs, the old rows of the shifted tail are reported as extras; extras are tagged rows inside this file's prompt range, so a different import for the same character whose time range overlaps also shows up as extras)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pnpm ops memory:repair-fact-timestamps --env dev`                                                                        | Rewrite `memory_facts.valid_from` to the newest source episode time (backward-only, idempotent)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pnpm ops memory:cleanup --env dev`                                                                                       | Remove duplicate memories                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm ops memory:cleanup --dry-run`                                                                                       | Preview what would be deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pnpm ops memory:cleanup --force`                                                                                         | Skip confirmation (required for prod)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm ops memory:backfill-facts --env dev --dry-run`                                                                      | Report fact-backfill scope (groups/windows)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `pnpm ops memory:backfill-facts --env dev --limit 5`                                                                      | Canary: enqueue the first N extraction windows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pnpm ops memory:backfill-facts --env dev`                                                                                | Enqueue fact extraction over all uncovered memories                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pnpm ops memory:backfill-facts --env dev --include-covered`                                                              | Re-extract and REPLACE prior unlocked observed facts for already-covered memories (destructive — propagates via `sync_tombstones`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm ops memory:mine-goldens --env dev --persona-id <uuid>`                                                              | Mine a stratified retrieval-eval sample (LOCAL-ONLY output in gitignored `reports/goldens-mining/`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pnpm ops memory:mine-conversation-goldens --env dev --owner <discordId> --persona-id <uuid>`                             | Mine real owner-only user turns + their fold windows (the honest re-baseline input; LOCAL-ONLY)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pnpm ops memory:mine-attachment-goldens --env dev --owner <discordId> --persona-id <uuid>`                               | Mine owner-only attachment-bearing turns, pre-split for the search-query allocation A/B (LOCAL-ONLY)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pnpm ops memory:anonymize-goldens`                                                                                       | Apply the owner-promoted swap map (`swap-map.json`); refuses on surviving entities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm ops memory:render-pilot --env dev --personality <slug> --answer-model <id> --judge-model <id> --summary-model <id>` | Three-arm memory-render pilot (V/F/S render + eval); LOCAL-ONLY output in gitignored `reports/render-pilot/`. `--glm-provider <openrouter\|zai-coding>` routes answer/summary/voice GLM calls (default `zai-coding`, the flat-rate coding plan); `--summary-thinking <disabled\|high>` (default `disabled`) and `--answer-thinking <disabled\|high>` (default `high`) control extended reasoning on that provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pnpm ops memory:summarize --env dev --personality <slug> --dry-run`                                                      | Report the ≥95% flip gate, fact coverage, dead and failed rows by error class, and the token estimate — no jobs enqueued                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pnpm ops memory:summarize --env dev --personality <slug>`                                                                | Enqueue archive-summary pre-warm jobs for the personality's hot (recently-retrieved) rows; idempotent by memory id, so re-running is safe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm ops memory:summarize --env dev --personality <slug> --include-cold`                                                 | Also sweep cold (rarely/never-retrieved) rows behind the hot budget                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

**Use case:** After migrations or data imports, check for and clean up duplicate memory embeddings.

### BullMQ lazy retention (`memory:backfill-facts`)

BullMQ's `removeOnComplete.age` (24h) and `removeOnFail.age` (7d) do not set Redis TTLs — expired records are only evicted inside `moveToFinished` when another job finishes. `memory:backfill-facts` therefore calls `queue.clean` for expired `completed` and `failed` records before enqueueing, and checks `queue.getJob(jobId)` before `queue.add` so still-retained deterministic `jobId`s are reported as skipped (with their BullMQ state breakdown, including `prioritized`) instead of silently counted as enqueued.

## Digest Commands

Recent-days digest generation — the read-only candidate report and the manual refresh trigger:

| Command                                                                   | Description                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm ops digest:candidates --env dev`                                    | Report every (persona, personality) pair currently due for a digest generation, the 12/day-vs-1,440 gate, and a rough per-generation token estimate — read-only                                                                                              |
| `pnpm ops digest:refresh --env dev --persona <uuid> --personality <slug>` | Force one pair back to `pending` with a fresh `requested_at`, bypassing the routine regeneration interval; the next attempt consumes the stamp, success or failure; `--dry-run` previews without writing, `--force` skips the production confirmation prompt |

## Retention Commands

Data-minimization tooling for the inactivity retention/purge epic:

| Command                                                       | Description                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `pnpm ops retention:preview --env dev`                        | Report the purge-eligible cohort + character impact (**read-only**)                                                      |
| `pnpm ops retention:backfill-last-active --env dev --dry-run` | Report which users' `last_active_at` would advance                                                                       |
| `pnpm ops retention:backfill-last-active --env dev`           | Seed `last_active_at` from historical activity (forward-only, idempotent)                                                |
| `pnpm ops retention:backfill-last-active --env prod --force`  | Skip the production confirmation prompt                                                                                  |
| `pnpm ops retention:notify --env prod`                        | DM the deletion warning (and any due reminders) to the reachable branch — starts grace clocks, sends the second notice   |
| `pnpm ops retention:purge --env prod`                         | **ERASE** the purge-eligible cohort (one gateway call per account; stops early on breaker/lease loss — re-run to resume) |
| `pnpm ops retention:reconcile-off-db --env prod`              | Retry avatar cleanup a completed purge still owes (idempotent)                                                           |

**`retention:preview` is safe to run against prod** — it mutates nothing and has
no confirmation prompt. It reads the cohort from the gateway
(`GET /internal/retention/preview`) rather than querying locally, so the report
reflects exactly the eligibility predicate a purge would act on. It needs the
Railway CLI logged in (credentials come from the `api-gateway` service's
variables).

A user is purge-eligible when they are **unreachable** (DMs permanently failed,
or their Discord account is gone) **and** inactive past the retention window.
The bot owner and any `retention_exempt` account — including the Orphaned
Characters sentinel — are always excluded.

`retention:notify` sends two grace-cycle notices per reachable-but-inactive
user, never more than one of each: the **warning** (starts the 30-day grace
clock) and, once the warning has stood 23-30 days with no activity, a
**reminder** — the second and last notice, restating the same deletion date.
A user's `retention_reminded_at` stamp records the reminder was sent; any bot
activity clears both stamps (`retention_notified_at` and
`retention_reminded_at`), exiting the pipeline entirely.

## Characters Commands

| Command                                                                          | Description                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pnpm ops characters:import --env dev --dir ./cards`                             | Dry run: report what an import of every card in `./cards` would do       |
| `pnpm ops characters:import --env dev --dir ./cards --apply`                     | Write the changes (create/update) via the gateway                        |
| `pnpm ops characters:import --env dev --dir ./cards --rename-map ./renames.json` | Treat cards whose slug is a rename-map value as an update to the old row |
| `pnpm ops characters:import --env dev --dir ./cards --create-new my-slug`        | Allow `my-slug` to create despite matching an owned row's name           |
| `pnpm ops characters:import --env dev --dir ./cards --allow-foreign other-slug`  | Allow updating `other-slug` even though another user owns that row       |
| `pnpm ops characters:import --env dev --dir ./cards --only aria,kestrel`         | Import only the named card slugs from `--dir`                            |
| `pnpm ops characters:import --env dev --dir ./cards --as-user <discordId>`       | Act as `<discordId>` instead of the bot owner (`BOT_OWNER_ID`)           |
| `pnpm ops characters:import --env prod --dir ./cards --apply --force`            | Skip the production confirmation prompt (for non-interactive use)        |

`characters:import` is a **dry run by default** — it never writes without
`--apply`, and `--apply --env prod` asks for interactive confirmation before
writing anything (`--force` skips it, for non-interactive/scripted use).
Every card is validated against the same schema the Discord
`/character import` command uses before any gateway call is made, so an
invalid card among the selected files aborts the whole run with zero writes
and zero network calls — **unless `--only` is given**, in which case a file
that can't even be read or parsed as JSON has no slug to match against
`--only`, so it can't be told apart from a file you didn't select: it prints
a yellow `skipped (unreadable/invalid JSON, cannot match --only): <file>`
warning instead of failing the run. Without `--only`, every file in `--dir`
is implicitly selected and such a file still fails the run as before. A
missing or unreadable `--dir` itself fails immediately with zero gateway
calls. It builds each card's payload with the same `buildImportPayload`
mapping bot-client's import command uses and writes through the same
`POST /user/personality` / `PUT /user/personality/:slug` routes, so update
semantics match the route exactly: **an absent field on the card leaves the
stored value untouched, and `isPublic` is never written by an update**
(reported as "not applied by update" — change visibility with the visibility
toggle on the `/character edit` dashboard). A card's `avatarData` /
`voiceReferenceData` always report as `changed` when present — they're opaque
data (base64/data-URI blobs), so there's nothing to diff against the stored
value.

A card matching an existing slug you own is reported as `changed` (with the
differing field names) or `unchanged`. A card with no existing row is `new`
unless its name/displayName matches a row you already own (in the gateway's
existing roster, or an EARLIER `new` card in the same batch), in which case
it is `refused` as a likely duplicate — override per-card with
`--create-new`. "Owned" means the row's PRIMARY owner: a row shared with the
acting user as a co-owner is `refused` the same as any other foreign row
unless the card's slug is listed in `--allow-foreign`. Two cards in the same
batch that would write the same row — same slug twice, or a direct card and a
`--rename-map` card landing on the same target — are not both applied: the
later one is `refused` as `same target as <earlier card's slug> (same
batch)`, with no override flag. `--rename-map` treats a card whose slug
is a JSON map value as an update to the row at the map's key (the old slug)
rather than a create at the new one — and since the gateway only allows a
bot owner to change a slug, a rename attempted by `--as-user` is always
`refused`. A rename whose TARGET slug is a 403 for the acting user (checked
after the source-side checks, before the "already exists" check) is `refused`
as `rename target <slug> not visible to the acting user`. `--dir` is scanned
recursively for every `*.json` file, but the
rename-map file itself is skipped by that scan (by resolved path) when it
happens to sit inside `--dir`, so it is never misread as a card.

Needs the Railway CLI logged in (credentials come from the `api-gateway`
service's variables, same as the retention commands above); `--as-user`
requires a Discord snowflake (17-20 digits) and is otherwise rejected before
any gateway call. Under `--as-user`, a slug the acting user cannot see (a 403
from the gateway) is `refused` per card — "not visible to the acting user" —
without aborting the rest of the run. A non-owner `--as-user` run aborts
before classification even starts — zero writes — when the number of PRIVATE
(`isPublic: false`) rows in the gateway's list is at or above 100, the same
cap `fetchUserPersonalities` applies to its private owned/co-owned query:
past that point the private roster the run would classify against may itself
be truncated. The co-owner id lookup that feeds that same query is also
capped at 100, and the tool cannot detect that truncation from the list
response.

## Telemetry Commands

| Command                                   | Description                                                                                                                                                                                                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops telemetry:report --env prod`    | Command discoverability report over `command_events` (**read-only**)                                                                                                                                                                                                                                 |
| `pnpm ops telemetry:inference --env prod` | Inference usage report over `usage_logs` — tokens, BYOK split, latency, cache hit rate (**read-only**)                                                                                                                                                                                               |
| `pnpm ops telemetry:upstream --env prod`  | Serving-host report over `llm_diagnostic_logs` — OpenRouter upstream host per model, failed requests, finish reasons (stop, length, content_filter, error, other), empty replies, average output tokens (**read-only**, default window = diagnostic log retention, `DIAGNOSTIC_LOG_RETENTION_HOURS`) |

## Context Commands

Quick codebase state for AI session startup:

| Command                              | Description                    |
| ------------------------------------ | ------------------------------ |
| `pnpm ops context`                   | Show full session context      |
| `pnpm ops context --verbose`         | Include detailed file lists    |
| `pnpm ops context --skip-migrations` | Skip migration check (faster)  |
| `pnpm ops session:save`              | Save current state for later   |
| `pnpm ops session:save --notes "x"`  | Save with notes                |
| `pnpm ops session:load`              | Restore previous session state |
| `pnpm ops session:clear`             | Clear saved session            |

**Context output includes:**

- Git branch and recent commits
- CI status (pass/fail/pending)
- Uncommitted changes summary
- CURRENT.md excerpt
- Next-items and current-work sections (currently empty: the code reads the retired `ROADMAP.md` / `CURRENT_WORK.md`, TASK-493)
- Pending migrations (optional)

**Session save/load:** Captures state to `.claude-session.json` for continuity across sessions.

**Use case:** Run `pnpm ops context` at start of AI session. Use `session:save` before ending a session.

## Inspect Commands

Runtime state inspection for debugging:

| Command                                    | Description                                        |
| ------------------------------------------ | -------------------------------------------------- |
| `pnpm ops inspect:queue`                   | Show BullMQ queue stats                            |
| `pnpm ops inspect:queue --env prod`        | Inspect production queue                           |
| `pnpm ops inspect:queue --verbose`         | Show job payloads                                  |
| `pnpm ops inspect:queue --failed-limit 10` | Show more failed jobs                              |
| `pnpm ops inspect:dlq`                     | View failed jobs in the BullMQ dead-letter queue   |
| `pnpm ops inspect:redis-key <key>`         | Read one key from an env's Redis (prints the host) |
| `pnpm ops inspect:tts-configs`             | List all `tts_configs` rows for the current env    |

**Output includes:**

- Queue counts (waiting, active, completed, failed)
- Recent failed jobs with error messages
- Active job details (in verbose mode)

**Use case:** Debug BullMQ/async issues, check for stuck or failed jobs.

## Maintenance Mode

Quiesce user-facing traffic for destructive-migration windows (bot-client
replies with a friendly notice, api-gateway 503s below `/health`). The flag
lives in Redis; `on` waits ~5s for service flag-caches to converge, PAUSES both
BullMQ queues (`ai-requests` + `scheduled-jobs` — waiting/delayed jobs and cron
ticks park until `off`), then waits only for ACTIVE jobs to finish. A large
waiting backlog never blocks `on`. Full sequence: `/tzurot-deployment`.

| Command                                       | Description                                         |
| --------------------------------------------- | --------------------------------------------------- |
| `pnpm ops maintenance status --env prod`      | Show flag state + queue depth                       |
| `pnpm ops maintenance on --env prod`          | Enable + converge + drain (`--skip-drain` bypasses) |
| `pnpm ops maintenance off --env prod`         | Disable; traffic resumes within ~5s                 |
| `pnpm ops maintenance on --drain-timeout 300` | Longer drain deadline (seconds; default 120)        |

## Logs Commands

Fetch and analyze Railway service logs:

| Command                                 | Description                                                       |
| --------------------------------------- | ----------------------------------------------------------------- |
| `pnpm ops logs --env dev`               | Fetch logs from all dev services                                  |
| `pnpm ops logs --env prod`              | Fetch logs from production                                        |
| `pnpm ops logs --service api-gateway`   | Logs from specific service                                        |
| `pnpm ops logs --filter "@level:error"` | Server-side Railway query DSL                                     |
| `pnpm ops logs --lines 200`             | Fetch more lines (default: 100; clamped at the CLI's ~5000 cap)   |
| `pnpm ops logs --request-id <uuid>`     | Incident dig: local-match a request ID, sweeping all app services |
| `pnpm ops logs --job-id <id>`           | Incident dig: local-match a BullMQ job ID (ANDs with request-id)  |
| `pnpm ops logs --since 2h`              | Time floor (ISO-8601 or `45m`/`6h`/`2d`); local pino-time filter  |
| `pnpm ops logs --follow`                | Stream logs in real-time (not combinable with dig flags)          |

**Correlation dig flags** (`--request-id`/`--job-id`/`--since`) deliberately match
**locally** over a fetched window instead of using the server `--filter` DSL —
that engine routinely misses hyphenated tokens (UUIDs). With no `--service`,
the dig sweeps bot-client + api-gateway + ai-worker in labeled sections. It
reads the CURRENT deployment; for older windows use
`railway deployment list` + `railway logs <deployment-id>`.

**Output includes:**

- Colorized output (errors=red, warnings=yellow)
- Service and environment context
- Tips for common queries

**Use case:** Debug production issues, trace one request/job across services, monitor logs in real-time.

## Release Commands

Cover the full release lifecycle: bump versions before the release PR, draft and verify release notes, and finalize develop-vs-main alignment after the release merges.

| Command                                                                              | Description                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops release:bump 3.0.0-beta.49`                                                | Bump version in all package.json files (refuses when CURRENT.md still declares the previous release)                                                                                                                       |
| `pnpm ops release:bump 3.0.0 --dry-run`                                              | Preview bump without writing (the CURRENT.md check still applies)                                                                                                                                                          |
| `pnpm ops release:bump 3.0.0 --allow-stale-current`                                  | Bump anyway when CURRENT.md was deliberately not reset                                                                                                                                                                     |
| `pnpm ops release:draft-notes`                                                       | Draft release-notes skeleton from PRs merged since the previous tag (emits an inline HTML warning comment + stderr warning when Breaking Changes are present)                                                              |
| `pnpm ops release:draft-notes --from v3.0.0-beta.103`                                | Draft starting from a specific tag (else auto-discovered via `git describe --match 'v[0-9]*'`)                                                                                                                             |
| `cat /tmp/notes.md \| pnpm ops release:verify-notes`                                 | Verify a notes draft references every merged PR in range exactly once (exits 1 on missing/extra/duplicate refs or an unremoved Breaking Changes draft HTML warning comment; emits a non-blocking Breaking Changes warning) |
| `pnpm ops release:range`                                                             | List PRs merged since the previous tag, classified runtime vs. non-runtime, plus the range's diff size                                                                                                                     |
| `pnpm ops release:range --from v3.0.0-beta.103`                                      | Range starting from a specific tag (else auto-discovered via `git describe --match 'v[0-9]*'`)                                                                                                                             |
| `pnpm ops release:migration-preview`                                                 | Preview the prod migrations in the release range (always dry-run; accepts no flags)                                                                                                                                        |
| `pnpm ops release:premigrate`                                                        | Apply the release range's migrations to prod BEFORE merging the release PR (refuses destructive shapes)                                                                                                                    |
| `pnpm ops release:develop-ci`                                                        | Preflight on develop's last non-board push/dispatch run: 0 success, 1 finding, 2 none, 3 unclassifiable, 4 error                                                                                                           |
| `pnpm ops release:publish 3.0.0-beta.155 --notes-file /tmp/notes.md`                 | Tag + publish the GitHub Release with correct latest/prerelease flags (refuses unfinalized notes, including an unremoved Breaking Changes draft HTML warning comment)                                                      |
| `pnpm ops release:publish 3.0.0-beta.155 --notes-file /tmp/notes.md --broadcast-all` | Publish notes that carry a Breaking Changes section (major: DMs every default-level user); refused without the flag (still refuses an unremoved draft HTML warning comment)                                                |
| `pnpm ops release:finalize`                                                          | Rebase develop onto main after a release PR merges (step 6 of the git-workflow release flow). Interactive prompt.                                                                                                          |
| `pnpm ops release:finalize --yes`                                                    | Skip the force-push confirmation prompt (required on non-TTY stdin)                                                                                                                                                        |
| `pnpm ops release:finalize --dry-run`                                                | Preview the finalize steps without executing                                                                                                                                                                               |

**Use cases:**

- `release:bump` — before cutting the release PR, bump the monorepo version so it ships tagged correctly. It also gates the PREVIOUS release's close-out: CURRENT.md's `> **Version**: vX` header must equal package.json's current version, which is exactly what a skipped CURRENT.md reset looks like. The reset itself stays human judgment; `--allow-stale-current` bypasses the check for a deliberate exception.
- `release:draft-notes` — generate the skeleton for the release PR body; edit as needed before submitting. Auto-discovers the previous tag via `git describe --match 'v[0-9]*'` when `--from` is omitted. When any PR lands under `### Breaking Changes`, emits an inline HTML warning comment in stdout and a yellow warning on stderr noting that Breaking Changes is for user-facing breaks only (classifies as major, DMs default-level users, requires `--broadcast-all` on `release:publish`) and to move internal breaks under "Database Migrations" or deploy notes.
- `release:verify-notes` — CI/pre-publish gate: confirms every merged PR in the tag-to-HEAD range appears in the notes exactly once, and exits 1 if the notes still contain the unremoved `Breaking Changes` draft HTML warning comment. Also emits a non-blocking stderr warning when a non-empty `Breaking Changes` section is present so the user-facing-only rule and `--broadcast-all` consequence surface before `release:publish`.
- `release:range` — the deterministic answer to "how many PRs since the last release, how many touch runtime, and how big is the diff?" Reuses `release:draft-notes`'s enumeration, so it can never disagree with it; use this instead of a hand-rolled `gh pr list` query. Prints two independent cut triggers: the runtime-PR count (prod risk, ~10) and the range's changed-file count against GitHub's 300-file diff-rendering ceiling (review capacity, advisory at 250) — a mostly-non-runtime range can trip the second without moving the first. The diff-size count folds in untouched tracked versioned `package.json` files from `origin/<base>` for the upcoming `release:bump` commit so pre-bump counts project the release PR's post-bump size. When the file count can't be measured it warns on stderr rather than omitting the line silently. It exits 3 when either cut trigger fires — the machine-readable close-the-train flag (`/tzurot-git-workflow` § Release Procedure step 3); exit 3 is a signal, not a tool failure — the report above it is complete (under pnpm the tripped exit also surfaces as an `ELIFECYCLE` failure banner after the report, and it stops any `&&` chain there — by design, a tripped backstop should stop a blind chain). Exit 0 means under both (or an unmeasurable file count with the runtime count low), and exit 1 = an uncaught error or a usage error, per cli.ts's dispatch.
- `release:premigrate` — run BEFORE merging the release PR so auto-deploy lands into a ready schema; destructive shapes need `--allow-destructive` inside a maintenance window, and a migration marked `-- tzurot:apply-after-deploy` needs `--allow-marked` (or, better, merge first and `db:migrate` after) (see `.claude/rules/03-database.md` § Deployment). Also cross-checks that dev has applied the release range's migrations before premigrating prod (`prisma migrate status` against dev) — refuses if dev is behind, naming the range and dev's own status; `--allow-dev-pending` overrides. Because of that cross-check, a prod premigrate needs the **dev** Railway link too; a missing link surfaces as that same unreachable refusal, with the Railway URL-fetch error quoted. An unreachable dev is reported separately from a behind dev and refuses on its own terms — `--allow-dev-pending` does not cover it, since that flag asserts dev's state is known.
- `release:publish` — after the release merge, tag and publish the GitHub Release from the verified notes file. It refuses notes with a non-empty Breaking Changes section unless `--broadcast-all` is passed, and unconditionally refuses notes containing the unremoved `Breaking Changes` draft HTML warning comment even with `--broadcast-all`.
- `release:finalize` — run after the release PR merges to main. Keeps develop's SHAs aligned with main's so the next release PR doesn't show phantom "conflicts with main." Rebases in whichever non-prunable worktree holds `develop` (or in a temporary detached worktree if none does), without checking out `main` or `develop` in the invoking tree. If `main` introduced commits whose content differs from `develop` and finalize is run from another checkout, `.husky/pre-push` refuses the push on tree mismatch — re-run from the `develop` worktree (or check out `develop`) to complete the push.

## GitHub Commands

**🚨 Use these instead of `gh pr edit` (which is broken):**

| Command                                                    | Description                                                                                                                                                                                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops gh:pr-info <n>`                                  | Get PR title, body, state                                                                                                                                                                                |
| `pnpm ops gh:pr-reviews <n>`                               | Get all reviews on a PR                                                                                                                                                                                  |
| `pnpm ops gh:pr-comments <n>`                              | Get line-level review comments                                                                                                                                                                           |
| `pnpm ops gh:pr-conversation <n>`                          | Get conversation comments                                                                                                                                                                                |
| `pnpm ops gh:pr-edit <n> --title "..."`                    | Edit PR title                                                                                                                                                                                            |
| `pnpm ops gh:pr-edit <n> --body "..."`                     | Edit PR body                                                                                                                                                                                             |
| `pnpm ops gh:pr-edit <n> --body-file f.md`                 | Edit PR body from file                                                                                                                                                                                   |
| `pnpm ops gh:pr-all <n>`                                   | Get all PR info at once                                                                                                                                                                                  |
| `pnpm ops gh:ci-gate <n> [--sha <sha>]`                    | Wait for CI and the review run, then report checks; `--sha` defaults to the PR head (arm in a Monitor; see `05-tooling.md` § PR Monitoring)                                                              |
| `pnpm ops gh:runs-for-sha [--sha <sha>] [--branch <name>]` | Run list for a commit (`--sha` defaults to HEAD, `--branch` to the current branch); an empty result prints a `RUNS_*` sentinel with its evidence, never bare absence (see `pr-monitoring.md` § Outcomes) |

These use `gh api` directly, bypassing the broken GraphQL calls.

## Xray Commands

Analyze TypeScript codebase structure via AST parsing. Extracts classes, functions, interfaces, types, imports, and lint suppressions.

| Command                                 | Description                                                             |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `pnpm ops xray`                         | Full analysis (terminal format)                                         |
| `pnpm ops xray --summary`               | File-level overview (no per-declaration list)                           |
| `pnpm ops xray bot-client`              | Analyze a single package                                                |
| `pnpm ops xray bot-client ai-worker`    | Analyze multiple packages                                               |
| `pnpm ops xray --format md`             | Markdown output (GFM tables, for LLMs)                                  |
| `pnpm ops xray --format json`           | JSON output (for tooling)                                               |
| `pnpm ops xray --summary --output f.md` | Write summary to file                                                   |
| `pnpm ops xray --include-private`       | Include non-exported declarations                                       |
| `pnpm ops xray --include-tests`         | Include test files                                                      |
| `pnpm ops xray --imports`               | Include import analysis (auto for md/json)                              |
| `pnpm ops xray --suppressions`          | Lint-suppression audit report (by rule + justification)                 |
| `pnpm ops xray --suppressions --check`  | CI gate: exit 1 on any unjustified suppression (runs in `pnpm quality`) |

**Options:**

- `--format <fmt>` - Output format: `terminal` (default), `md`, `json`
- `--summary` - File-level overview without individual declarations (64% smaller output)
- `--include-private` - Include non-exported declarations (default: exported only)
- `--include-tests` - Include `*.test.ts` and `*.spec.ts` files
- `--imports` - Include import analysis (defaults to on for md/json, off for terminal)
- `--output <file>` - Write to file instead of stdout

**Health warnings:** Xray flags packages that exceed thresholds (>3000 lines, >40 files, >50 exports, >400-line files, >8 avg decl/file, >20 lint suppressions).

**Suppression tracking:** Counts `eslint-disable`, `eslint-disable-next-line`, `@ts-expect-error`, and `@ts-nocheck` comments as tech debt signals. Extracts rule names and justifications where present.

**Generated code:** `generated/` directories are automatically excluded from analysis.

**Use case:** Architectural overview, tech debt assessment, LLM context for refactoring.

## Surface Inventory Commands

Type-checked inventory of bot-client's discord.js API surface. Builds a ts-morph Program over `services/bot-client/tsconfig.json`, resolves every call / new / property-access / enum-member / option-key site to its declaration, and keeps the sites whose declarations live under discord.js / @discordjs/* / discord-api-types. The committed snapshot pair lives in `docs/reference/conformance/`.

| Command                                        | Description                                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `pnpm ops surface:inventory`                   | Terminal report: every category, unclassified detail, totals + timing                          |
| `pnpm ops surface:inventory --format json`     | JSON form (snapshot document plus `elapsedMs` at top level)                                    |
| `pnpm ops surface:inventory --format markdown` | Markdown form (the snapshot markdown, without touching files)                                  |
| `pnpm ops surface:inventory --write`           | Regenerate and write the snapshot pair in `docs/reference/conformance/`                        |
| `pnpm ops surface:inventory --check`           | Byte-compare the committed pair against fresh output; exit 1 on drift (runs in `pnpm quality`) |

**Options:**

- `--format <fmt>` - Output format: `terminal` (default), `json`, `markdown`
- `--write` - Write `discord-surface.json` + `discord-surface.md` (the pair is prettier-exempt; refresh and commit together)
- `--check` - Drift gate; a missing snapshot file counts as drift

**Notes:** The `unclassified` bucket is required and never dropped — unmapped discord.js classes and object-literal keys surface there; methods and property accesses land in `client-methods` (a brand-new method still trips the drift gate, as a `client-methods` diff). Enum members whose container no table names surface in `discord-enums` under container-qualified names (`ButtonStyle.Primary`); message-payload option keys with no builder receiver land in `message-options` (Webhook receivers stay `webhook-options`). doc-109 Appendix A groups 4 (voice) and 7 (snowflakes) are semantic and stay manual. `rest-outside-helpers` sees string-literal URLs only (a URL assembled at runtime is invisible to it).

## Test Audit Commands

Ratchet audits to enforce test coverage (CI runs these automatically):

| Command                                  | Description                                                  |
| ---------------------------------------- | ------------------------------------------------------------ |
| `pnpm ops test:audit`                    | Run both contract and service audits                         |
| `pnpm ops test:audit-contracts`          | Audit API schema contract test coverage                      |
| `pnpm ops test:audit-services`           | Audit service component test coverage                        |
| `pnpm ops test:audit --strict`           | Fail on ANY gap (not just new ones)                          |
| `pnpm ops test:audit --update`           | Update the unified baseline + meta block (both audits)       |
| `pnpm ops test:audit-contracts --update` | Update baseline after adding contract tests                  |
| `pnpm ops test:audit-services --update`  | Update baseline after adding component tests                 |
| `pnpm ops test:tiers`                    | Report the per-package test-tier distribution (report-only)  |
| `pnpm ops test:generate-schema`          | Regenerate the PGLite schema SQL from Prisma                 |
| `pnpm ops test:lane`                     | Print resolved checkout test lane (`--provision` creates DB) |

**How ratchets work:**

- Baselines track known gaps (`.github/baselines/*.json`)
- CI passes if no NEW gaps are introduced
- Use `--update` to accept current state after closing gaps
- Use `--strict` to see ALL gaps (existing + new)

**Drift detection (Layer 3):** `test:audit` hard-fails when the baseline's stored `configHash` doesn't match the current measurement-affecting config. Bumping `TEST_AUDIT_IMPL_VERSION` (in `packages/tooling/src/audits/audit-version.ts`) invalidates baselines and forces an explicit `--update` refresh. The `--update` path is the only sanctioned way to refresh the meta block; hand-editing the baseline JSON skips meta updates and produces subtle staleness.

See `tzurot-testing` skill for chip-away workflow details and [`docs/reference/audit-enforcement.md`](../audit-enforcement.md) for the audit-tool infrastructure.

## Mutation-Score Commands

Stryker ratchet over the tracked packages (`MUTATED_PACKAGES` in `packages/tooling/src/mutation/mutation-check.ts`):

| Command                                   | Description                                                                                                                                                      |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops mutation:check`                 | CI gate: per-package score must stay ≥ baseline − `graceMargin`                                                                                                  |
| `pnpm ops mutation:check --summary`       | Emit the JSONL audit-summary line                                                                                                                                |
| `pnpm ops mutation:gate`                  | CI skip gate: `run=false` when the diff can't move any tracked score (fail-open)                                                                                 |
| `pnpm ops mutation:update-baseline`       | Write current scores to the baseline (needs a fresh LOCAL report per tracked package)                                                                            |
| `pnpm ops test:mutation-scoped`           | Assertion-gap finder: Stryker over the diff's added/changed lines (manifest-derived eligible packages, not `MUTATED_PACKAGES`; NoCoverage gates like a survivor) |
| `pnpm ops test:mutation-scoped --dry-run` | Print the planned per-package Stryker invocations without running them                                                                                           |

Reports come from `pnpm --filter @tzurot/<pkg> test:mutation`. When `mutation:check` fails on a genuine drop, close the test gaps it names — never hand-edit the baseline.

`test:mutation-scoped` is the local per-hunk companion (not wired into CI): its eligible package set is derived from package manifests (`@stryker-mutator/core` in `package.json` plus a `stryker.config.mjs`), not `MUTATED_PACKAGES`. It runs one Stryker invocation per affected eligible package over exactly the lines `--base` (default `origin/develop`) sees added or changed, and exits 1 on any scoped survivor or not-covered mutant — the mechanical form of "prove a new assertion can fail".

## Secrets Commands

Rotation ledger (`secret_rotations`, per-env, sync-excluded) driving the daily owner-channel nag:

| Command                                                                           | Description                                                                                               |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `pnpm ops secrets:rotation-status --env prod`                                     | Show the ledger with overdue state                                                                        |
| `pnpm ops secrets:mark-rotated <name> --env prod`                                 | Stamp the ledger: `<name>` was rotated now (manual rotations)                                             |
| `pnpm ops secrets:rotate-byok --env prod --stage 1`                               | Staged BYOK key rotation (1=stage, 2=re-encrypt rows, 3=finalize); needs `TZUROT_RAILWAY_API_TOKEN_<ENV>` |
| `pnpm ops secrets:rotate-env --env dev --name INTERNAL_SERVICE_SECRET`            | Rotate a shared Railway secret: generate, upsert, redeploy inheritors, stamp                              |
| `pnpm ops secrets:rotate-env --env prod --name INTERNAL_SERVICE_SECRET --stage 1` | Staged rotation for a dual-accepting name (1=stage, 2=roll, 3=finalize)                                   |

BYOK rotation is breakage-free via the dual-key window in `common-types/utils/encryption.ts` — never rotate `API_KEY_ENCRYPTION_KEY` by hand-replacing the variable. `--stage 1` first stages the new key as a decrypt-only `API_KEY_ENCRYPTION_KEY_NEXT` on both services, redeploys each and waits for its superseded deployment to report a not-live status (`REMOVED`, `SKIPPED` or `FAILED`; `CRASHED` counts as live), refuses unless each service's only live deployment is the one it just started, and only then swaps `PREVIOUS`/`CURRENT` and deletes `NEXT` (one more restart per service; the environment's running image must already contain the `NEXT`-aware code, which the tool does not check — see `ENCRYPTION_KEY_ROTATION.md`). `--stage 2` restarts api-gateway, then ai-worker, and waits for each new deployment to reach `SUCCESS` before it re-encrypts any row (one extra restart per service per rotation; run it off-peak, since an ai-worker restart may interrupt its in-flight jobs), and it refuses with no row re-encrypted if, once the waits finish, api-gateway's `API_KEY_ENCRYPTION_KEY` or `API_KEY_ENCRYPTION_KEY_PREVIOUS` differs from its first read or is missing, or if api-gateway and ai-worker no longer agree on them. Stages 2 and 3 also refuse while a `NEXT` that differs from `CURRENT` is still staged on either service (an interrupted stage 1 prepare); stage 3 deletes a leftover `NEXT` that equals `CURRENT`. An interrupted stage 1 whose redeploys never triggered is therefore recovered by running stage 2 alone. Its readiness preflight still refuses a service whose latest deployment is `FAILED`, `CRASHED`, `REMOVED` or `SKIPPED`, which needs fixing in the Railway dashboard until its latest deployment is `SUCCESS` first (`deploy:redeploy` has the same readiness check). `--stage 3` refuses when no rotation window is open or when `API_KEY_ENCRYPTION_KEY_PREVIOUS` still equals `API_KEY_ENCRYPTION_KEY` (an interrupted stage 1), and `--stage 3 --resume` finishes an interrupted stage 3 whose `PREVIOUS` deletes already completed.

`secrets:rotate-env` rotates a plain shared secret with a brief 401 mismatch window while services redeploy on the new value at different times, UNLESS the name's verifier dual-accepts `<NAME>_PREVIOUS` (`INTERNAL_SERVICE_SECRET`, verified by api-gateway) — for those, `--stage 1|2|3` is required and there is no window: stage 1 preserves the old value and redeploys only the verifier, stage 2 redeploys the verifier first and waits for that deployment to reach `SUCCESS` (which restarts the verifier once more, after stage 1's restart, making an interrupted stage 1 recoverable by running stage 2) before rolling the presenters and recording a `<NAME>_ROLLED` marker (the SHA-256 of the current primary) on the verifier, and stage 3 refuses without a `<NAME>_ROLLED` marker matching the current primary, clears `_PREVIOUS`, and removes `<NAME>_ROLLED`.

## Security Commands

| Command                                 | Description                                                                                                                                                                                          |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops security:advisories`          | Open Dependabot advisories: severity + fix version + scope (direct / direct-stale-lockfile / transitive / direct+transitive / override-ceiling / legacy-manifest / fixed-on-develop-pending-release) |
| `pnpm ops security:advisories --json`   | Machine-readable surface                                                                                                                                                                             |
| `pnpm ops security:advisories --strict` | Exit non-zero on an actionable (fix-available, not already fixed on `develop`) high/critical                                                                                                         |

`pnpm ops security:advisories` classifies each open Dependabot advisory into seven scopes from workspace manifests, root `pnpm.overrides`, and the resolved lockfile: **direct** (declared, no vulnerable lockfile copy; Dependabot auto-PRs the fix), **direct-stale-lockfile** (every vulnerable copy satisfies a workspace declaration — fix via a normal direct bump or lockfile refresh, no `pnpm.overrides` needed), **transitive** (undeclared; Dependabot opens no PR, fix via a manual `pnpm.overrides` bump) and **direct+transitive** (declared, but a vulnerable transitive copy resolves outside workspace declarations — Dependabot cannot PR either; fix via a manual `pnpm.overrides` bump), **override-ceiling** (workspace npm advisory whose `firstPatched` version crosses an upper-bound ceiling in root `pnpm.overrides` — `pnpm install` stays pinned below the fix until the cap is manually raised after reviewing breaking changes; scope is per advisory, so other vulnerable copies not under the cap may still need their own fix once the cap is raised), **legacy-manifest** (excluded directory such as `tzurot-legacy/package.json`, outside root `pnpm.overrides` reach — edit that manifest directly or deliberately defer), and **fixed-on-develop-pending-release** (open on `main`, vulnerable range absent from `origin/develop`'s lockfile — already fixed on `develop`, closes once merged to `main`, excluded from `--strict`).

Run it in the release security-preflight. `fixed-on-develop-pending-release` compares against the local `origin/develop` ref, so run `git fetch origin` first. Degrades to "unavailable" (never blocks) when the alerts API can't be read.

## Codegen Commands

| Command                                  | Description                                                    |
| ---------------------------------------- | -------------------------------------------------------------- |
| `pnpm ops codegen:routes`                | Generate the route-manifest-derived client classes             |
| `pnpm ops codegen:routes --check`        | CI drift gate: fail if the committed generated files are stale |
| `pnpm ops codegen:command-types`         | Generate the type-safe slash-command option schemas            |
| `pnpm ops codegen:command-types --check` | CI drift gate for the generated command-option schemas         |

## Topology Commands

| Command                              | Description                                                      |
| ------------------------------------ | ---------------------------------------------------------------- |
| `pnpm ops topology:generate`         | Print the cross-service coverage topology                        |
| `pnpm ops topology:generate --write` | Write `coverage-topology.json`                                   |
| `pnpm ops topology:check`            | CI gate: fail if the committed `coverage-topology.json` is stale |

## Resource Profile Commands

Concurrency/heap profiles for the root turbo scripts — resolution contract in
[`resource-profiles.md`](resource-profiles.md):

| Command                               | Description                                     |
| ------------------------------------- | ----------------------------------------------- |
| `pnpm ops resource:env`               | Print the resolved profile + env additions (sh) |
| `pnpm ops resource:env --format json` | Same, as JSON (profile, trigger, knobs, env)    |

## CPD Commands

Filtered copy-paste detection ratchet — same structural shape as test:audit:

| Command                                  | Description                                                 |
| ---------------------------------------- | ----------------------------------------------------------- |
| `pnpm cpd`                               | Run jscpd (writes `reports/jscpd/jscpd-report.json`)        |
| `pnpm ops cpd:filtered`                  | Post-filter + breakdown (excludes call-dominant)            |
| `pnpm ops cpd:filtered --show-pairs 25`  | Show top 25 remaining file pairs                            |
| `pnpm ops cpd:check`                     | CI ratchet gate (drift-detected)                            |
| `pnpm ops cpd:update-baseline`           | Refresh baseline + meta block                               |
| `pnpm ops cpd:update-baseline --dry-run` | Preview without writing                                     |
| `pnpm ops cpd:check --allow-stale`       | Judge an old report anyway (all three cpd commands take it) |

All three `cpd:*` commands refuse a jscpd report older than the files it scanned (run `pnpm cpd` first); `--allow-stale` downgrades that to a warning.

`cpd:check` fails on either `filteredLines > baseline + graceMargin` OR `configHash` drift. The post-filter excludes fragments where ≥80% of classifiable lines are call-expression shape — see [`docs/reference/CPD_CAMPAIGN_AUDIT.md`](../CPD_CAMPAIGN_AUDIT.md) for the rationale. Bump `FILTER_IMPL_VERSION` (in `packages/tooling/src/cpd/postFilter.ts`) when the heuristic changes.

## Cache Commands

Two unrelated caches share the `cache:` namespace: `cache:inspect` / `cache:clear` act on the **local Turborepo build cache** (`.turbo/`, dev-machine only), while `cache:clear-credit-exhaustion` / `cache:prefix-diff` act on **runtime state in a target environment** (Redis and the diagnostic store) and therefore take `--env`.

| Command                                                                   | Description                                                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `pnpm ops cache:inspect`                                                  | Report local Turborepo cache size, file count, and oldest/newest entry                                 |
| `pnpm ops cache:clear`                                                    | Delete the local Turborepo cache to force fresh builds (`--dry-run` previews)                          |
| `pnpm ops cache:clear-credit-exhaustion --env prod --user-id <discordId>` | Delete one BYOK user's OpenRouter credit-exhaustion Redis entry (operator escape valve after a top-up) |
| `pnpm ops cache:clear-credit-exhaustion --env dev --system`               | Same, for the system-bucket entry (guest mode / system-key fallback)                                   |
| `pnpm ops cache:prefix-diff --env dev --channel <snowflake>`              | Diff consecutive requests' system prompts for a channel to diagnose provider prompt-cache misses       |
| `... --personality <uuid>`                                                | Restrict the diff to one personality                                                                   |
| `... --limit <pairs>`                                                     | Row budget as pairs (per-stream pairing may yield fewer) — default 5, **max 100**                      |

**`cache:clear-credit-exhaustion`** requires exactly one of `--user-id` or `--system`; supplying both or neither is rejected. Keys mirror `CreditExhaustionCache` in ai-worker (`nocredits:openrouter:user:<discordId>` / `nocredits:openrouter:system`).

**`cache:prefix-diff`** requires `--channel` (read verbatim from argv — a Discord snowflake exceeds `MAX_SAFE_INTEGER` and would be corrupted by cac's number coercion). It fetches the channel's diagnostic rows in a subprocess against the target env, groups them into per-personality streams, finds the first byte divergence between each consecutive pair of system prompts **within a stream**, and names the prompt section the divergence landed in. Pairing is per stream because provider prompt caches key per model+stream: in a channel carrying two personalities the rows interleave, and a cross-personality pair is not a cache-miss event at all. Diagnostic rows live 7d, so it reaches back about a week — recent cache behavior, not long-run history. The `--limit` cap exists because the subprocess returns `limit + 1` full prompt payloads over a 128MB `maxBuffer`; an uncapped limit against prod overflows it and the run dies mid-transfer. `--show-divergence [chars]` additionally prints the shared tail plus each side's differing text at the divergence, because the section name alone cannot distinguish a roster member arriving from one leaving from a bio edit from a reordering from a field flickering on an entry that did not otherwise move — each a different fix. The window is verbatim prompt text and may contain a participant's persona bio, so it stays off by default and its output belongs in the terminal, not in a commit message or task file.

## Guard Commands

Structural enforcement checks that hard-fail CI on findings:

| Command                                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops guard:boundaries`                  | Service-boundary imports (bot-client never imports Prisma directly, etc.) (audit-class, `--summary` not yet wired)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pnpm ops guard:duplicate-exports`           | Same name exported from multiple files within a package (CI gate, intentionally not audit-class — no `--summary`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pnpm ops guard:no-export-star`              | Fail if any production `src/**` uses `export *` (re-masks knip's dead-export tracing) (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pnpm ops guard:memory-content-writers`      | Fail if any production `src/**` has a new Prisma or literal-SQL `memories.content` writer outside the allowlist (keeps stored summaries from going stale) (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm ops guard:build-scripts`               | Fail if a `tsc`-invoking `build` script doesn't clear `dist` + `tsconfig.tsbuildinfo` first (turbo cache poisoning across a branch switch) (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pnpm ops guard:lockfile-keys`               | Fail if `pnpm-lock.yaml` contains duplicate mapping keys or YAML parse errors (CI + pre-push gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pnpm ops guard:prompt-tags`                 | Fail if a structural prompt tag is emitted but not classified (protected vs known-unprotected) (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pnpm ops guard:commands-doc`                | Fail when `docs/commands.md` drifts from the bot-client command modules (that table renders live on the website)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pnpm ops guard:ops-doc`                     | Fail when a registered `pnpm ops` command has no row in this file (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pnpm ops guard:readme`                      | Fail when README.md and related public docs (CONTRIBUTING.md, docs/architecture.md, docs/self-hosting.md) drift from the repo (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pnpm ops guard:repo-settings`               | Fail when deletion of a long-lived branch (`main`, `develop`) is reachable via GitHub settings, or when the main ruleset requires a status check with no job in `origin/main`'s ci.yml (release preflight + `ops health`; NOT a CI gate — CI tokens can't read rulesets, so it would degrade to a no-op there)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `pnpm ops guard:repo-settings --json`        | Emit the raw deletion-safety surface as JSON                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pnpm ops guard:monitor-command`             | Fail when the CI-monitor command drifts between the hook, `05-tooling.md`, and the git-workflow skill (CI gate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pnpm ops guard:commit-scope-sync`           | Fail when the commit-scope prose in `05-tooling.md` or the git-workflow skill drifts from `allScopes` in `commitlint.config.cjs` (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm ops guard:env-example`                 | Fail when `.env` and `.env.example` declare different active keys; prints key names only and skips when `.env` is absent (pre-push only, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pnpm ops guard:hook-probes`                 | Run every `.claude/hooks/*.probe.sh`, and fail when a hook script has neither a probe nor a written reason (CI gate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm ops guard:dockerfile-dist`             | Service Dockerfile runner stages copy every runtime workspace dep's dist (CI gate, not audit-class)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pnpm ops guard:claude-content-refs`         | Skill/rule `pnpm ops` references resolve to registered commands; warns on stale `lastUpdated` (audit-class, `--summary`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pnpm ops guard:openrouter-routing`          | Pinned OpenRouter host slugs in `OPENROUTER_ROUTING.PINNED_MODELS` exist on OpenRouter's live `/api/v1/models/<id>/endpoints` listing; degrades to `warn` when offline (audit-class, `--summary`, runs in `ops health`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm ops guard:test-taxonomy`               | The test-tier taxonomy is single-sourced in `TESTING.md` and linked from the rule + skill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pnpm ops guard:workflow-sync`               | Fail when the claude workflow files differ from origin/main (a develop-first change silently disables claude-review)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm ops guard:proposal-links`              | Every `docs/proposals/backlog/*.md` has an inbound link                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm ops guard:proposal-links --summary`    | Emit JSONL summary line (for aggregator)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pnpm ops guard:audit-tool-docs`             | Every registered audit tool has a non-stub WHY.md (bidirectional check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm ops guard:audit-tool-docs --summary`   | Emit JSONL summary line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm ops guard:gate-parity`                 | `pnpm quality` chain and CI lint job must not drift (justified `CI_ONLY`/`LOCAL_ONLY` allowlists; stale entries flagged)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pnpm ops lines:check`                       | Always-loaded surfaces (`.claude/rules/*.md` total, `CURRENT.md`, `.claude/skills/*/SKILL.md` total) within LINE and BYTE budgets, plus a hard 147,000-char `.length` ceiling on `CLAUDE.md` + rules (audit-class, `--summary` wired; `--breakdown` ranks every file worst-first by bytes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pnpm ops lines:update-baseline`             | Make budget growth explicit on both dimensions (`--dry-run` supported; `--surface <name>` refreshes one surface only — `rules`, `current`, or `skills`; same meta contract as `cpd:update-baseline`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm ops health [--report-file <path>]`     | Layer-5 aggregator: run every summary-capable audit tool and print one consolidated report; `--report-file` also writes that report (from `## Audit health` onward) as Markdown to `<path>` and a JSON verdict sidecar (`overall`, `measuredRef`, per-tool status) to `<path>.json`; stdout is unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pnpm ops health:post-webhook --file <path>` | Post ONE pointer (verdict, not-ok tool count, measured ref, `<report>` and `<run>` links) to `DISCORD_AUDIT_WEBHOOK_URL`, built from the `<path>.json` sidecar (`--file` default `health-report.md`); unset webhook URL, or report and sidecar both missing outside a run, are exit-0 no-ops; both missing inside a run posts a "no report produced" line and exits 1; a sidecar missing, unparseable or tool-less beside a report posts "verdict unknown" and exits 1, as does any other read or delivery failure; optional `DISCORD_AUDIT_REPORT_URL` (https; never logged) adds the report link, an invalid value posts without it and exits 1; run link from `GITHUB_SERVER_URL`/`GITHUB_REPOSITORY`/`GITHUB_RUN_ID`; optional `DISCORD_AUDIT_THREAD_ID` posts to that thread (a non-snowflake exits 1 before any POST) |

`guard:ops-doc` keeps THIS file honest: the command set it checks comes from a scan of the registrar sources in `packages/tooling/src/commands/`, and a command passes on a loose match (`pnpm ops <name>` anywhere in the file, or a backtick span holding exactly the name). Per-option coverage is out of scope. Deliberately-undocumented commands go on the justified `UNDOCUMENTED_ALLOWLIST` in `check-ops-doc.ts`.

`guard:readme` checks `CONTRIBUTING.md`'s Project Structure tree vs. on-disk `services/`/`packages/` directories, `README.md`'s Prerequisites Node/pnpm versions vs. `package.json` `engines`, every fenced `pnpm <script>` in `README.md` and `CONTRIBUTING.md` vs. root `package.json` scripts, `README.md`'s Slash Commands section vs. shipped slash and message context-menu commands, and every relative link/anchor in `README.md`, `CONTRIBUTING.md`, and `docs/architecture.md` vs. the files and headings that actually exist. The command-list class has no allowlist. It also validates `docs/self-hosting.md` (fenced root and `--filter` scripts, env-table variable names against `.env.example`, and relative links/anchors).

`guard:proposal-links` also hard-fails on single-segment proposal basenames (`memory.md`, `api.md`) because they defeat the word-boundary regex's precision. Multi-segment kebab-case or SCREAMING_SNAKE_CASE only.

`guard:repo-settings` encodes one invariant: deletion of a long-lived branch must be UNREACHABLE. `delete_branch_on_merge` deletes the head branch on EVERY merge (the per-merge `--delete-branch` flag is irrelevant), and GitHub performs that delete with admin privileges — so it passes straight through a ruleset that lists `bypass_actors`. CRITICAL fires only on the combination (auto-delete on AND some long-lived branch deletion-reachable); a missing `deletion` rule is HIGH on its own; bypass actors on `main` are MEDIUM. Bypass actors on `develop` are **deliberate** (needed for `release:finalize`'s force-push and the sanctioned direct doc-commit path) and are never a finding on their own. Network-dependent: it degrades to an "unavailable" line and exits 0 when `gh` can't answer. A second invariant: every main-required context must be a job `origin/main`'s `ci.yml` actually produces — matrix legs are expanded from `strategy.matrix` (a `name:` template with `${{ matrix.<key> }}` or GitHub's default `job (values)`) and a context is satisfied only by an EXACT produced context; a job present without that leg is its own HIGH. HIGH on violation, and a report-only WARNING for a develop-only context whose exact context has reached main (`fixup-check` exempt). An unreadable `origin/main` degrades only the required-checks sub-surface (one `unavailable` line), never the deletion-safety verdict, and a missing `origin/main` ref is fetched first (`ensureRef`, shared with `guard:workflow-sync`).

`guard:audit-tool-docs` is self-registered — its own WHY.md is subject to its own check. The bidirectional sweep also detects orphan WHY.md files (files in the tooling tree with no registry entry). See [`docs/reference/audit-enforcement.md`](../audit-enforcement.md) for the full pattern.

## Voice Commands

| Command                                | Description                                                    |
| -------------------------------------- | -------------------------------------------------------------- |
| `pnpm ops voice-refs:audit`            | Probe Personality voice references against the Mistral 30s cap |
| `pnpm ops voice-refs:audit --env dev`  | Same, against Railway dev database                             |
| `pnpm ops voice-refs:audit --env prod` | Same, against Railway prod database (interactive confirmation) |
| `pnpm ops voice-refs:audit --json`     | JSON output for scripting / piping                             |

**Why this exists:** Mistral Voxtral TTS rejects reference audio >30s with a 400 error. The `TtsDispatcher` silently falls through to self-hosted voice-engine, so operators never see the downgrade unless they grep ai-worker logs. This audit surfaces all references in one report sorted by duration, color-coded by severity (red = over cap, yellow = within 0.5s of cap, green = comfortable margin).

**Requirements:** `ffprobe` (part of `ffmpeg`) must be installed on the host running the command. If missing, every probe will return errored with "ffprobe spawn failed".

## Feedback Commands

| Command                                                        | Description                                                                                                                                        |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops feedback:cleanup-posts --env dev`                    | Dry-run scan of `FEEDBACK_CHANNEL_ID`: counts live `user_feedback` rows to backfill, duplicate live posts, and orphaned posts to delete (no edits) |
| `pnpm ops feedback:cleanup-posts --env dev --apply`            | Backfill `owner_channel_message_id` on live NULL rows and delete orphaned Discord posts whose `user_feedback` row is gone                          |
| `pnpm ops feedback:cleanup-posts --env prod --apply [--force]` | Same against production (prompts for confirmation unless `--force`; `--dry-run` and `--apply` are mutually exclusive)                              |

## Prompt Commands

| Command                                                           | Description                                                                                           |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `pnpm ops prompt:mine-voice-probes --env dev --owner <discordId>` | Mine OWNER-ONLY conversation probes for the voice-consistency harness (LOCAL-ONLY, gitignored output) |
| `... --personalities lilith,the-fluffle`                          | Override the activity auto-pick with explicit personality slugs                                       |
| `... --depths 5,10,15,20,25,30 --cutoff <iso>`                    | Probe depths in prior turns · anchor cutoff (default: the beta.190 deploy instant)                    |

**Why this exists:** the caching epic's Phase-1→2 exit gate replays real conversations through competing prompt-assembly arms (old vs restructured) and compares persona voice. This miner produces the probe corpus: per personality, one anchor (a real assistant reply) per conversation-depth stratum, with the triggering user turn + the prior window + the real logged reply (`referenceReply`, the harness's validity anchor). **Privacy scope:** `--owner` is required; only that operator's conversations are mined, and any probe whose window contains another user's turn is dropped.

### `prompt:replay` (TASK-1772)

Replay saved diagnostic-log turns EXACTLY as logged (`save`) or rebuilt from dev/local DB history and arbitrary git refs (`rebuild`), apply file-driven variants, and score. Dev/local DB only, no deploy, no database write. Outputs carry conversation-derived payloads and live ONLY under gitignored `reports/` (mode 0600 files / 0700 dirs); the console prints counts, paths, latencies, parity summaries, and verdicts — never message or reply content.

| Command                                                                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm ops prompt:replay save --env dev --owner <discordId>`                                      | Mine error-free dev `llm_diagnostic_logs` rows for the owner into a sample JSON (default `--days 7`, the retention window) so turns outlive the 7-day purge                                                                                                                                                                                                                                                                                                                                                                      |
| `pnpm ops prompt:replay rebuild --env dev --owner <discordId> --from-sample <file>`              | Rebuild prompts for turns in an exact sample JSON (including `characterBlurbs` and `recentDaysDigest` enrichments) and print exact-vs-rebuilt per-section parity + dev DB sync exclusions disclosure; `--parity-out <file>` saves the zero-text parity JSON under `reports/`                                                                                                                                                                                                                                                     |
| `pnpm ops prompt:replay rebuild --env dev --owner <discordId> --days 30 --personalities <slugs>` | Rebuild owner-only prompts directly from `conversation_history` (>7d look-back beyond diagnostic retention, dropping any window containing a non-owner user row); supports `--limit`, `--real-messages auto\|true\|false`, `--omit-enrichments`, `--skip-embeddings`, and `--ref <git-ref>` (checks out and imports `services/ai-worker/src/` from a detached temporary worktree while `@tzurot/*` workspace packages resolve from the main checkout's `node_modules`/`dist`, recorded in `rebuildMeta.workspacePackagesCommit`) |
| `pnpm ops prompt:replay run --sample <file> --variants <file>`                                   | Replay: base TWICE per turn (mandatory noise floor) + each variant `--repeats` times, sequentially, on the z.ai plan; `--model` overrides, `--limit`, `--interleave`, `--dry-run` (zero calls), `--resume`, `--label`; output `reports/prompt-replay/run-<label>/`                                                                                                                                                                                                                                                               |
| `pnpm ops prompt:replay score --label <name> --patterns <file>`                                  | Score a run dir: pattern counts (JSON array of `{name, regex}`, case-insensitive) + the base-vs-base noise floor; `--patterns` optional                                                                                                                                                                                                                                                                                                                                                                                          |
| `pnpm ops prompt:replay score --label <name> --judge-question "…"`                               | Blind order-swapped judge per base-vs-variant pair via a headless `claude` subprocess (default model `opus`, `--seed` fixes the A/B order); `--judge-base-floor` also judges base-vs-base as the judge's own disagreement floor                                                                                                                                                                                                                                                                                                  |
| `... prompt:replay run --variants` variants file                                                 | `{ "variants": [ { "name", "edits": [...] } ] }`; edit kinds: `replace-in-section` (section id + exact find), `replace-section`, `append-system`, `append-after-history` (appends to the last message — the logged shape embeds per-turn text there), `remove-block` (tag); a missing target FAILS LOUDLY pre-flight (all missing targets + available ids/tags listed, nothing replayed, no spend)                                                                                                                               |

**Why this exists:** the 7-day diagnostic retention destroys the exact logged prompts before any prompt-variant experiment can use them; this family mines them once and replays the byte-identical payloads so variant deltas read against a real base. Section edits use `assembledPrompt.systemPromptSections` (`{id, tier, offset, chars}` — `offset` indexes into the system message's content). **Spend model:** model calls hit the owner's flat-rate z.ai coding plan (`ZAI_CODING_API_KEY` fetched at runtime from Railway dev ai-worker, never printed or stored); judge calls hit the Anthropic side of the owner's `claude` CLI.

## Package.json Shortcuts

Root `package.json` provides shortcuts for common ops CLI commands:

| Script                        | Maps To                          | Description                |
| ----------------------------- | -------------------------------- | -------------------------- |
| `pnpm focus:lint`             | `pnpm ops dev:lint`              | Lint changed packages      |
| `pnpm focus:test`             | `pnpm ops dev:test`              | Test changed packages      |
| `pnpm focus:build`            | `pnpm ops dev:focus build`       | Build changed packages     |
| `pnpm test:summary`           | `pnpm ops dev:test-summary`      | Summarize test results     |
| `pnpm audit:*`                | `pnpm ops test:audit-*`          | Coverage ratchet audits    |
| `pnpm with-env`               | `pnpm ops run --env`             | Run with Railway env       |
| `pnpm bump-version`           | `pnpm ops release:bump`          | Bump monorepo version      |
| `pnpm focus:typecheck`        | `pnpm ops dev:typecheck`         | Typecheck changed packages |
| `pnpm generate:pglite`        | `pnpm ops test:generate-schema`  | Regenerate PGLite schema   |
| `pnpm generate:command-types` | `pnpm ops codegen:command-types` | Generate command type defs |
| `pnpm update-deps`            | `pnpm ops dev:update-deps`       | Update dependencies        |
