# Railway Operations Guide

**Purpose**: Operational guide for deploying and managing Tzurot v3 on Railway

> **For CLI command syntax**: See `docs/reference/RAILWAY_CLI_REFERENCE.md`

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Initial Deployment](#initial-deployment)
3. [Environment Variables](#environment-variables)
4. [Database Operations](#database-operations)
5. [Volume Setup (Avatars)](#volume-setup-avatars)
6. [IDE Database Access](#ide-database-access)
7. [CI/CD Integration](#cicd-integration)
8. [Troubleshooting](#troubleshooting)

---

## Architecture Overview

Tzurot v3 is a monorepo with up to 5 services deployed to Railway:

| Service            | Purpose                               | Port |
| ------------------ | ------------------------------------- | ---- |
| **bot-client**     | Discord bot (Discord.js)              | -    |
| **api-gateway**    | HTTP API (Express)                    | 3000 |
| **ai-worker**      | AI processing + vector memory         | 3001 |
| **voice-engine**   | Optional self-hosted STT/TTS (Python) | 8000 |
| **tzurot-website** | Static site for `tzurot.org` (Astro)  | -    |

### Required Railway Services

| Service        | Purpose                    | Auto-configured |
| -------------- | -------------------------- | --------------- |
| **PostgreSQL** | Relational data + pgvector | `DATABASE_URL`  |
| **Redis**      | BullMQ job queue + caching | `REDIS_URL`     |

**Note**: pgvector is included in Railway's PostgreSQL addon - no separate vector database needed.

### Private Networking

Services communicate via Railway's private network:

```
bot-client → http://api-gateway.railway.internal:3000
api-gateway → http://ai-worker.railway.internal:3001
```

---

## Initial Deployment

### 1. Connect Repository

1. Go to Railway dashboard → "New Project"
2. Select "Deploy from GitHub repo"
3. Choose your `tzurot` repository

### 2. Add Database Services

1. Click "+ New Service" → "Database" → "Add PostgreSQL"
2. Click "+ New Service" → "Database" → "Add Redis"

### 3. Deploy Application Services

Railway auto-detects services from `railway.json`. If not:

1. Click "+ New Service" → "Empty Service"
2. Set root directory (e.g., `services/bot-client`)
3. Railway auto-detects Dockerfiles (uses `turbo prune` for dependencies)

### 4. Configure Environment Variables

See [Environment Variables](#environment-variables) section below.

### 5. Verify Deployment

**Check service health**:

```bash
curl https://api-gateway-<your-deployment>.railway.app/health
```

**Expected startup logs**:

```
[BotClient] Connected to Discord as YourBot#1234
[APIGateway] Server listening on port 3000
[AIWorker] BullMQ worker started, pgvector connection: OK
```

---

## Environment Variables

### Quick Setup (Recommended)

```bash
# Preview what will be set
pnpm ops deploy:setup-vars --env dev --dry-run

# Apply to development
pnpm ops deploy:setup-vars --env dev

# Apply to production
pnpm ops deploy:setup-vars --env prod
```

The script reads from your `.env` file and sets variables in Railway.

### Variable Categories

**Shared (all services)**:

| Variable             | Description                               |
| -------------------- | ----------------------------------------- |
| `DATABASE_URL`       | PostgreSQL connection (includes pgvector) |
| `REDIS_URL`          | Redis connection                          |
| `AI_PROVIDER`        | AI provider (e.g., `openrouter`)          |
| `OPENROUTER_API_KEY` | OpenRouter API key                        |
| `NODE_ENV`           | Environment (`production`/`development`)  |
| `LOG_LEVEL`          | Logging verbosity                         |

**bot-client only**:

| Variable            | Description            |
| ------------------- | ---------------------- |
| `DISCORD_TOKEN`     | Discord bot token      |
| `DISCORD_CLIENT_ID` | Discord application ID |

**api-gateway only**:

| Variable | Description                 |
| -------- | --------------------------- |
| `PORT`   | Listen port (default: 3000) |

**ai-worker only**:

| Variable             | Description                       |
| -------------------- | --------------------------------- |
| `WORKER_CONCURRENCY` | Concurrent jobs (default: 5)      |
| `PORT`               | Health check port (default: 3001) |

### Database URL Strategy

Railway provides two PostgreSQL connection types:

| Type        | Use For                           | URL Format                |
| ----------- | --------------------------------- | ------------------------- |
| **Private** | Service-to-service (faster, free) | `*.railway.internal:5432` |
| **Public**  | External access (IDE, local dev)  | `*.proxy.rlwy.net:<port>` |

**For Railway services**: Use `${{Postgres.DATABASE_URL}}` (private network)

**For local development**: Use `DATABASE_PUBLIC_URL` (TCP proxy)

**No connection pooler may front the gateway's DB path.** The api-gateway's
fast pool sets its `statement_timeout`/`lock_timeout`/`idle_in_transaction_session_timeout`
GUCs via the Postgres `options` startup string, and a boot probe
(`verifyPoolTimeouts`) **fails gateway boot** if they didn't apply — a loud
crash beats silently reverting to unbounded-hang behavior. Poolers that strip
startup parameters (PgBouncer in transaction mode, Prisma Accelerate, pgpool)
therefore cause a boot crash whose error message names the stripped GUCs. If a
pooler is ever introduced, set the GUCs another way first (per-role
`ALTER ROLE ... SET`, or pooler passthrough config). See
`fastPoolConnectionOptions` in `packages/common-types/src/services/poolConfig.ts`.

### Managing Variables

```bash
# List variables (use --json for parsing)
railway variables --service api-gateway
railway variables --json

# Set variable
railway variables --set "KEY=value" --service api-gateway

# Delete variable - the CLI cannot; tzurot wraps the public API instead
pnpm ops deploy:var-delete --env dev --service api-gateway --name KEY   # needs TZUROT_RAILWAY_API_TOKEN_DEV (or _PROD for --env prod)
# Dashboard fallback: Railway Dashboard → Service → Variables → Delete
```

### Setting Up Shared Variables in Dashboard

1. Go to Project Settings → Shared Variables
2. Select environment (development/production)
3. Add each shared variable
4. Click "Share" button → Select all services

### Syncing to Production

1. Switch to production environment in dashboard
2. Click "Sync" → Select "development" as source
3. Review diff carefully
4. Adjust production-specific values:
   - `NODE_ENV=production`
   - `LOG_LEVEL=info`
5. Click "Sync" to apply

---

## Database Operations

### Using pnpm ops (Recommended)

```bash
# Check migration status
pnpm ops db:status --env dev
pnpm ops db:status --env prod

# Run pending migrations
pnpm ops db:migrate --env dev
pnpm ops db:migrate --env prod --force  # Prod requires --force

# Open Prisma Studio
pnpm ops run --env dev npx prisma studio

# Run any script with Railway credentials
pnpm ops run --env dev tsx scripts/src/db/some-script.ts
```

### Migration Safety

> **CRITICAL**: Prisma migrations use your LOCAL `prisma/migrations/` folder!

Before running migrations:

1. Checkout the branch that matches deployed code
2. Verify migrations: `ls prisma/migrations/`
3. Confirm production code supports all schema changes

**See postmortem**: 2026-01-17 Wrong Branch Migration Deployment

---

## Volume Setup (Avatars)

Personality avatars are stored in a Railway volume mounted to api-gateway.

### Configuration

| Setting         | Value               |
| --------------- | ------------------- |
| **Service**     | api-gateway         |
| **Volume Name** | tzurot-avatars      |
| **Mount Path**  | /data               |
| **Size**        | 1GB (~2000 avatars) |
| **Cost**        | ~$0.25/GB/month     |

### Setup Steps

1. Navigate to api-gateway service in Railway
2. Go to "Volumes" tab → "New Volume"
3. Configure: Name=`tzurot-avatars`, Path=`/data`, Size=1GB
4. Click "Add Volume"

### Verify Setup

```bash
# Check volume is mounted
railway run --service api-gateway sh -c "ls -la /data"

# Create avatars directory
railway run --service api-gateway sh -c "mkdir -p /data/avatars"

# Check health endpoint
curl https://api-gateway-xxx.up.railway.app/health | jq '.avatars'
```

### Backup and Recovery

```bash
# Download all avatars
railway volume download tzurot-avatars --output ./avatars-backup

# Restore from backup
railway volume upload tzurot-avatars --source ./avatars-backup
```

---

## IDE Database Access

### JetBrains IDE Setup

1. **Get public URL**:

   ```bash
   railway environment development
   railway variables --json | jq -r '.DATABASE_PUBLIC_URL'
   ```

2. **In IDE** (WebStorm, IntelliJ):
   - Open Database tool window
   - Click + → Data Source → PostgreSQL
   - Enter: Host, Port, Database (`railway`), User (`postgres`), Password
   - Enable SSL: SSH/SSL tab → Use SSL: `require`
   - Test Connection → OK

3. **Pro tips**:
   - Create separate connections for dev and prod
   - Color-code production RED to avoid accidents
   - Name clearly: "Tzurot Dev", "Tzurot Prod"

### Enabling TCP Proxy

If `DATABASE_PUBLIC_URL` isn't available:

1. Go to Postgres service in Railway dashboard
2. Settings → Networking → Enable TCP Proxy
3. Railway generates `DATABASE_PUBLIC_URL`

---

## CI/CD Integration

### Branch-to-Environment Auto-Deploy

Both Railway environments auto-deploy from their respective branches. **No manual deploy step is required for either environment.**

| Branch    | Environment | Trigger                    |
| --------- | ----------- | -------------------------- |
| `develop` | dev         | Auto-deploys on every push |
| `main`    | prod        | Auto-deploys on every push |

When a feature PR merges into `develop`, dev redeploys automatically. When a release PR merges from `develop` into `main`, prod redeploys automatically. The Railway dashboard shows deploy progress for each service in the project.

**Schema changes do not auto-apply, and timing matters** because every service auto-deploys in parallel. For a **prod release**, migrate _before_ merging the release PR (`pnpm ops release:premigrate`) so auto-deploy lands into a ready schema — migrating after leaves new code on the old schema for the deploy window (the beta.140 incident). For **dev**, apply promptly after the push (`pnpm ops db:migrate --env dev`); the brief window is low-stakes. See `.claude/rules/03-database.md` § Deployment for the additive-vs-destructive distinction and `pnpm ops` syntax. For the full release procedure (premigrate → merge → tag → release sequence), see the `tzurot-git-workflow` skill.

### Watch Paths (per-service redeploy triggers)

Each service has a **Watch Paths** config (Railway dashboard → service → Settings → "Watch Paths") — gitignore-style globs that decide which file changes trigger a redeploy of that service. **This config lives only in the Railway dashboard; it is not in the repo.** That makes it invisible to code review and easy to forget when the monorepo structure changes — so it's documented here. Recorded 2026-06-03 (verified against the dashboard). The `tzurot-website` row was recorded 2026-11-08 from the Railway API and is checked by `pnpm ops deploy:watch-check`.

| Service          | Watch paths                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bot-client`     | `packages/**`, `services/bot-client/**`, `pnpm-lock.yaml`, `package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `turbo.json`, `prisma/**`           |
| `api-gateway`    | `packages/**`, `services/api-gateway/**`, + same root files                                                                                            |
| `ai-worker`      | `packages/**`, `services/ai-worker/**`, + same root files                                                                                              |
| `voice-engine`   | `services/voice-engine/**` only (standalone Python/FastAPI service; no Node-workspace deps; Dockerfile path set explicitly)                            |
| `tzurot-website` | `services/website/**`, `docs/legal/**`, `docs/guides/**`, `docs/commands.md`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.dockerignore` |

### Long probes on the dev voice-engine

Railway's serverless setting stops the container after 10 minutes without outside HTTP traffic. A process running inside it does not count, and neither does a `curl` to localhost, so a long model download or benchmark dies halfway. Before such a session, ask the owner to switch serverless off for the dev voice-engine in the Railway dashboard, and to switch it on again afterwards.

**Design intent — `packages/**`is deliberately broad.** The three Node services watch _all_ workspace packages rather than enumerating their exact runtime deps. This trades occasional unnecessary redeploys (e.g. a`packages/tooling`change redeploys all three even though none use it at runtime) for **never running stale code**. Erring broad is the correct defensive posture: the alternative — enumerating exact per-service package deps — is fragile and is precisely what caused the bot-client`@tzurot/clients`crash class (a _missing_ dependency reference). Because`packages/**` is broad, **extracting a new workspace package needs no watch-path change\*\* — it's covered automatically.

**Per-service Dockerfiles are covered** via `services/<self>/**` (the Dockerfile lives there), so a Dockerfile-only change does trigger that service's redeploy. `pnpm ops deploy:watch-check --env <dev|prod>` verifies the website's patterns against its Dockerfile.

**When to revisit:** only on monorepo _structure_ changes that move files out from under these globs — e.g. relocating `prisma/`, adding a new top-level source dir a service depends on, or adding a new service. Adding/removing a package under `packages/` or a service under `services/` needs nothing. Related in-repo gap (the Docker runtime-stage dist COPY, which _is_ manual per-package) is tracked by the `guard:dockerfile-dist` quick-win.

### GitHub Actions Example

```yaml
- name: Setup Railway Variables
  run: pnpm ops deploy:setup-vars --env dev --yes
  env:
    RAILWAY_TOKEN: ${{ secrets.RAILWAY_TOKEN }}
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    DISCORD_TOKEN: ${{ secrets.DISCORD_TOKEN }}
```

### Token Authentication

```bash
# Set token for CI/CD (no browser login needed)
export RAILWAY_TOKEN="your-token-here"

# Or use browserless login
railway login --browserless
```

---

## Troubleshooting

### Common Issues

| Symptom            | Check                 | Solution                  |
| ------------------ | --------------------- | ------------------------- |
| Service crashed    | `railway logs -n 100` | Check missing env vars    |
| Slow responses     | Logs for duration     | Check DB/Redis connection |
| Bot not responding | bot-client logs       | Verify DISCORD_TOKEN      |
| Migration failed   | `pnpm ops db:status`  | Apply with `db:migrate`   |

### Service Won't Start

1. Check logs: `railway logs --service <name> -n 100`
2. Verify env vars: `railway variables --service <name> --json`
3. Confirm DATABASE_URL and REDIS_URL are set

### bot-client: "Boot deadline exceeded" log line

`Boot deadline exceeded — exiting so the platform restart policy can recover`
means the bot-client boot watchdog fired: boot did not reach ready within 5
minutes (healthy boots take seconds), so the process exited 1 on purpose to
convert a silent hang into a platform restart. This is the fix for the
observed failure where a boot stalled indefinitely inside the boot-time
Discord command-deploy REST call while the deploy showed SUCCESS.

Reading it:

- **Expected outcome**: Railway restarts the service and the next boot
  usually succeeds (the observed hang was a transient REST stall). One
  occurrence needs no action beyond noticing it happened.
- **`lastPhase` field**: the last boot milestone that COMPLETED
  (`armed` = hang before the first milestone, i.e. inside command deploy;
  then `commands-deployed` → `commands-loaded` → `services-initialized` →
  `gateway-health-checked` → `logged-in`). It localizes the hang to the
  window AFTER the named phase.
- **Repeated firings back-to-back** mean the hang is persistent, not
  transient — investigate the window `lastPhase` points at (e.g. repeated
  `armed` = Discord REST or its network path; repeated
  `gateway-health-checked` = Discord login).
- Source: `services/bot-client/src/utils/bootWatchdog.ts`.

### Services Not Communicating

- Use Railway's internal networking (`.railway.internal`)
- Don't use public URLs for service-to-service calls
- Check PORT matches what service listens on

### Avatar Issues

**Volume not accessible** (`avatarStorage: false`):

```bash
railway run --service api-gateway sh -c "mount | grep /data"
railway run --service api-gateway sh -c "mkdir -p /data/avatars"
```

**404 on avatars**:

```bash
railway run --service api-gateway sh -c "ls -la /data/avatars"
```

### Rollback

1. Go to Deployments tab in Railway
2. Click on last working deployment
3. Click "Redeploy"

Or revert the git commit and push.

---

## Security Notes

- Never commit `.env` to git
- Railway variables are encrypted at rest
- Limit who has Railway project access
- Use strong passwords (Railway generates good defaults)
- Rotate compromised credentials immediately
- TCP proxy + SSL is safe for hobby-to-production projects

---

## References

- **CLI Reference**: `docs/reference/RAILWAY_CLI_REFERENCE.md`
- **Railway Docs**: https://docs.railway.com
- **Railway Volumes**: https://docs.railway.com/guides/volumes
