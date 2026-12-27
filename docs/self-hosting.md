# Self-Hosting Guide

Tzurot is MIT-licensed open-source software for running your own Discord AI character bot. This repository is the source code for hosting your own instance — from nothing to a character replying in Discord.

**Two paths are covered:**

- [Path 1: One machine](#path-1-one-machine-recommended) (recommended starting point — Node.js + containers, or native PostgreSQL and Redis)
- [Path 2: Deploying on Railway](#path-2-deploying-on-railway) (managed multi-service hosting)

## Costs, Free Tier, and Data Locality

### What is free

- **Tzurot itself**: MIT-licensed source code with no license fees.
- **Database and queue**: PostgreSQL (with `pgvector`) and Redis run on your own machine or host.
- **Embeddings**: Generated locally with `Xenova/bge-small-en-v1.5` — no external API key or billing.
- **Self-hosted voice (optional)**: The Python `voice-engine` service runs STT (Parakeet TDT) and TTS (Pocket TTS) locally without external API calls.
- **Discord bot application**: Creating and running a bot in the Discord Developer Portal is free.
- **OpenRouter free-tier models**: Your instance can route free-tier models through OpenRouter for guest mode (subject to OpenRouter's rate limits and model availability).

### What can cost money

- **Hosting**: Running on a VPS or Railway costs hosting fees (free on hardware you already own).
- **LLM usage**: Paid models on OpenRouter are billed to whichever key is used — either your host `OPENROUTER_API_KEY` or an individual user's BYOK key stored via `/settings apikey set`.
- **Optional cloud voice**: Mistral or ElevenLabs voice features use BYOK keys (or your own key) and are billed by those providers.

### What stays on your machine vs. what leaves it

| Stays on your host                                                                           | Leaves your host                                                                                            |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| PostgreSQL database (users, characters, conversation history, memories, encrypted BYOK keys) | Discord API & Gateway traffic (messages, slash commands, webhooks, attachments)                             |
| Redis (BullMQ queues, caches, ephemeral job state)                                           | LLM prompts & responses sent to OpenRouter                                                                  |
| Avatar PNG files under `AVATAR_STORAGE_PATH`                                                 | Optional cloud voice requests (Mistral or ElevenLabs, if configured/used)                                   |
| Local embedding inference (`Xenova/bge-small-en-v1.5`)                                       | One-time model weight downloads (Hugging Face) on first boot of `ai-worker` (and `voice-engine` if enabled) |
| Optional `voice-engine` audio processing                                                     |                                                                                                             |

---

## Path 1: One Machine (Recommended)

This path runs the three TypeScript services (`api-gateway`, `ai-worker`, and `bot-client`) on one Linux/macOS machine (or WSL2), with PostgreSQL and Redis in containers (or installed natively).

### 1. Prerequisites

- **Node.js 24** (`package.json` `engines.node` is the source of truth; avoid Node 25)
- **pnpm 10+** (`corepack enable` activates the pinned version)
- **git**, **openssl**, and **curl**
- **PostgreSQL 15+ with `pgvector`** and **Redis 7+** (via Docker/Podman containers, or native OS packages)

### 2. Create a Discord Application and Bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Open the **Bot** tab:
   - Click **Reset Token** and save the token for `DISCORD_TOKEN`.
   - Under **Privileged Gateway Intents**, enable both:
     - **Message Content Intent** (required to read messages for replies and channel activation)
     - **Server Members Intent** (required for member display names, roles, and guild info)
3. Open **OAuth2** -> **General** and copy the **Application ID** for `DISCORD_CLIENT_ID`.
4. Invite the bot to a test server via **OAuth2** -> **URL Generator**:
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: `View Channels`, `Send Messages`, `Send Messages in Threads`, `Read Message History`, `Embed Links`, `Attach Files`, `Add Reactions`, `Manage Webhooks` (required so characters post with their own name and avatar)
5. In Discord, enable **Developer Mode** (User Settings -> Advanced), right-click your profile -> **Copy User ID** for `BOT_OWNER_ID`, and optionally right-click your test server -> **Copy Server ID** for `GUILD_ID` (guild command registration updates instantly; global takes up to an hour).

### 3. Clone, Install, and Build

```bash
git clone https://github.com/lbds137/tzurot.git
cd tzurot
pnpm install --frozen-lockfile
pnpm build
```

### 4. Start PostgreSQL (with `pgvector`) and Redis

#### Option A: Containers (Docker or Podman)

Both `docker run` and `podman run` accept the same flags:

```bash
podman run -d --name tzurot-postgres --restart=always -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=tzurot -e POSTGRES_DB=tzurot -e POSTGRES_PASSWORD=tzurot_dev_password \
  -v tzurot-postgres-data:/var/lib/postgresql/data \
  docker.io/pgvector/pgvector:pg15

podman run -d --name tzurot-redis --restart=always -p 127.0.0.1:6379:6379 \
  -v tzurot-redis-data:/data \
  docker.io/library/redis:7-alpine redis-server --appendonly yes
```

Ports bind to `127.0.0.1` so Redis (which has no password here) is never exposed to your network. Replace `tzurot_dev_password` with a stronger password if this host is shared. With Podman, `--restart=always` does not survive a reboot on its own; enable `podman-restart.service` (`systemctl enable --now podman-restart`) or use systemd/Quadlet units.

#### Option B: Existing or Native PostgreSQL and Redis

If your machine or VM does not use Docker/Podman, install PostgreSQL 15+ with the matching `pgvector` package (for example `postgresql-15-pgvector` or `postgresql-16-pgvector`) and `redis-server`, start both services, and initialize the database and extensions:

```bash
# As the postgres OS user (e.g., via sudo -u postgres or su - postgres):
psql -c "CREATE ROLE tzurot LOGIN PASSWORD 'tzurot_dev_password';"
createdb -O tzurot tzurot
psql -d tzurot -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS citext;"

# Confirm Redis responds:
redis-cli -h 127.0.0.1 -p 6379 ping
# Expected output: PONG
```

If you run migrations as a non-superuser role, creating `vector` and `citext` ahead of time (as above) ensures the initial migration succeeds.

### 5. Configure `.env`

Copy the example file and create a writable directory for character avatars:

```bash
cp .env.example .env
mkdir -p ./data/avatars
echo "AVATAR_STORAGE_PATH=$PWD/data/avatars"
```

Generate two separate 32-byte hex secrets:

```bash
openssl rand -hex 32   # use for INTERNAL_SERVICE_SECRET
openssl rand -hex 32   # use for API_KEY_ENCRYPTION_KEY
```

Edit `.env` before running migrations or starting services:

- **Replace placeholders:** `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `BOT_OWNER_ID`, `OPENROUTER_API_KEY`, and `DATABASE_URL` (use the password you chose in Step 4).
- **Set or clear `GUILD_ID`:** paste your test server ID for instant guild command updates, or leave it blank (`GUILD_ID=`, removing `your_test_guild_id`) for global commands.
- **Fill in blank required values:** `INTERNAL_SERVICE_SECRET` and `REDIS_URL` (e.g. `redis://127.0.0.1:6379`).
- **Uncomment and set:** `API_KEY_ENCRYPTION_KEY`, `AVATAR_STORAGE_PATH` (paste the expanded absolute path printed above, **not** `./data/avatars`), and `REDIS_IP_FAMILY=4` (on IPv4-only hosts).
- **Switch `NODE_ENV`:** change `NODE_ENV=development` to `NODE_ENV=production` for normal hosting (otherwise `bot-client` refuses to boot unless `OUTBOUND_DM_ALLOWLIST` is set).

Every variable below exists in `.env.example`:

| Variable                  | Required                               | Notes                                                                                                                                    |
| ------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`           | Yes (`bot-client`)                     | Bot token from the Discord Developer Portal                                                                                              |
| `DISCORD_CLIENT_ID`       | Yes (command registration)             | Application ID from the Discord Developer Portal                                                                                         |
| `GUILD_ID`                | Optional                               | Test server ID for instant guild-scoped slash command registration; leave blank (`GUILD_ID=`) for global commands                        |
| `BOT_OWNER_ID`            | Recommended                            | Your Discord user ID (grants `/admin` and `/deny` access)                                                                                |
| `DATABASE_URL`            | Yes                                    | PostgreSQL URL matching Step 4's password, e.g. `postgresql://tzurot:tzurot_dev_password@127.0.0.1:5432/tzurot`                          |
| `REDIS_URL`               | Yes                                    | Redis URL, e.g. `redis://127.0.0.1:6379`                                                                                                 |
| `REDIS_IP_FAMILY`         | Yes on IPv4-only hosts                 | Uncomment and set `4` on IPv4-only machines/VMs; defaults to `6` for Railway private networking                                          |
| `INTERNAL_SERVICE_SECRET` | Yes                                    | Shared secret (`openssl rand -hex 32`) authenticating `bot-client` -> `api-gateway` requests                                             |
| `API_KEY_ENCRYPTION_KEY`  | Recommended (required on Railway)      | Uncomment and set 64-hex-char key (`openssl rand -hex 32`) for encrypting stored BYOK API keys. Back it up or stored keys cannot recover |
| `OPENROUTER_API_KEY`      | Yes (for host/guest AI replies)        | OpenRouter API key (or rely on users supplying BYOK keys via `/settings apikey set`)                                                     |
| `GATEWAY_URL`             | Optional locally / Yes across hosts    | `bot-client` -> `api-gateway` URL. Defaults to `http://localhost:3000`; use `http://127.0.0.1:3000` on IPv4-only hosts                   |
| `API_GATEWAY_PORT`        | Optional                               | Port `api-gateway` listens on (default `3000`)                                                                                           |
| `AVATAR_STORAGE_PATH`     | Yes (outside Railway)                  | Uncomment and set an **absolute** writable path (e.g. expanded `$PWD/data/avatars`); relative paths and unwritable `/data/avatars` fail  |
| `PORT`                    | Optional                               | Port for `ai-worker`'s health check server (default `3001`)                                                                              |
| `ENABLE_HEALTH_SERVER`    | Optional                               | Defaults to `true`; only `false` disables `ai-worker`'s `/health` endpoint                                                               |
| `NODE_ENV`                | Recommended                            | Change to `production` for normal hosting. When not `production`, `bot-client` refuses to boot unless `OUTBOUND_DM_ALLOWLIST` is set     |
| `OUTBOUND_DM_ALLOWLIST`   | Required if `NODE_ENV` != `production` | Comma-separated Discord user IDs allowed to receive proactive DMs                                                                        |
| `VOICE_ENGINE_URL`        | Optional                               | Base URL of self-hosted `voice-engine`, e.g. `http://127.0.0.1:8000`                                                                     |
| `VOICE_ENGINE_API_KEY`    | Optional                               | Shared secret for `voice-engine` requests if enabled                                                                                     |
| `PUBLIC_GATEWAY_URL`      | Optional                               | Public HTTPS URL for `api-gateway` (needed if Discord fetches stored avatars externally)                                                 |
| `PUBLIC_SITE_URL`         | Optional                               | Base URL for website links in user-facing messages (defaults to `https://tzurot.org`)                                                    |

> **Important:** The compiled Node.js services read `process.env` directly and do **not** auto-load `.env` via `dotenv`. Whenever you run migrations or start a service from a shell, export `.env` first:
>
> ```bash
> set -a && . ./.env && set +a
> ```

### 6. Apply Database Migrations

Export `.env` and apply all Prisma migrations:

```bash
set -a && . ./.env && set +a
pnpm ops db:deploy
```

This also regenerates the Prisma client under `packages/common-types/src/generated/prisma` (gitignored).

### 7. Register Discord Slash Commands

Outside Railway, `bot-client` does **not** auto-register slash commands on boot. With outbound HTTPS access to `discord.com` and a real `DISCORD_TOKEN` / `DISCORD_CLIENT_ID`, register them once (and re-run after updates that change commands):

```bash
pnpm --filter @tzurot/bot-client deploy-commands
```

This script loads `.env` from the repository root automatically. If `GUILD_ID` is set, commands register immediately to that server; if empty, they register globally.

### 8. Start Services and Verify Health Checks

Start each service in its own terminal (or under `systemd`, `tmux`, or a process manager), exporting `.env` in each shell first.

**1. `api-gateway`:**

```bash
set -a && . ./.env && set +a
pnpm start:gateway
```

Verify health:

```bash
curl -fsS http://127.0.0.1:3000/health
```

Expected: HTTP 200 JSON containing `"status":"healthy"` with `"redis":true`, `"queue":true`, and `"avatarStorage":true` (`uptime` is reported in milliseconds).

**2. `ai-worker`:**

```bash
set -a && . ./.env && set +a
pnpm start:worker
```

On a cold cache, the first boot downloads the local embedding model (`Xenova/bge-small-en-v1.5`), which can take 30–60 seconds depending on network speed. Later boots load from the local cache in under a second. Once ready, verify health:

```bash
curl -fsS http://127.0.0.1:3001/health
```

Expected: HTTP 200 JSON containing `"status":"healthy"`, `"memory":true`, and `"worker":true`.

**3. `bot-client`:**

```bash
set -a && . ./.env && set +a
pnpm start:bot
```

Watch the logs for the gateway health check succeeding and Discord login completing. Outbound DNS and HTTPS/WSS access to `discord.com` is required — on an offline or firewalled host, `bot-client` stops at `getaddrinfo ENOTFOUND discord.com` before authentication.

**Stopping services:**

- In foreground terminals, press `Ctrl+C` in each terminal. Under `systemd`, run `systemctl stop <unit>`.
- If you started a service detached via `pnpm start:*`, stop the child `node dist/index.js` process directly by PID (find it with `ps -ef | grep '[d]ist/index.js'` and `kill <pid>`). Killing only the outer `pnpm` wrapper can leave the child `node` process running and listening on its port. Avoid `pkill node` on shared machines.

> **Running the Node services in containers (overview, not tested in the VM proof):** The three Node service Dockerfiles (`services/api-gateway/Dockerfile`, `services/ai-worker/Dockerfile`, and `services/bot-client/Dockerfile`) build from the repository root, with a volume mount for `AVATAR_STORAGE_PATH` on `api-gateway`. The optional `services/voice-engine/Dockerfile` builds from `services/voice-engine` (see step 9). Two caveats if you containerize the Node services instead of running them on the host:
>
> - **Strip inline `# comments` from your env file:** Docker and Podman `--env-file` do not strip inline comments (unlike shell sourcing or dotenv), so `PORT=3001  # ai-worker port` fails validation inside a container.
> - **Use container/host names instead of `127.0.0.1`:** Inside a container, `127.0.0.1` and `localhost` refer to the container itself. Put all containers on a shared user-defined network (or `--network=host`) and point `DATABASE_URL`, `REDIS_URL`, and `GATEWAY_URL` at those container/host names.

### 9. Optional: Self-Hosted Voice (`voice-engine`)

If you want free local STT (Parakeet TDT) and TTS (Pocket TTS) without Mistral or ElevenLabs keys, build and run the Python FastAPI service:

```bash
podman build -t tzurot-voice-engine -f services/voice-engine/Dockerfile services/voice-engine
podman run -d --name tzurot-voice-engine --restart=always -p 127.0.0.1:8000:8000 \
  -v tzurot-voices:/app/voices \
  tzurot-voice-engine
```

Wait for model loading (first boot downloads voice model weights and can take a couple of minutes), then verify:

```bash
curl -fsS http://127.0.0.1:8000/health
```

Set `VOICE_ENGINE_URL=http://127.0.0.1:8000` (and `VOICE_ENGINE_API_KEY` if you protect the endpoint) in `.env` and restart `ai-worker`. With Podman, enable `podman-restart.service` (or use systemd/Quadlet units) if you want `--restart=always` to restart this container after a reboot.

### 10. First Character Reply in Discord

1. In your Discord server, run `/character create` to create your first character.
2. Mark a channel age-restricted (**Channel Settings** → **Overview** → **Age-Restricted Channel**), or use an existing age-restricted channel. Send your first message to the character there (`@<character-slug> hello`) — this completes the one-time age verification, after which you can chat anywhere (including non-NSFW channels and DMs).
3. After verifying, you can send `@<character-slug> <message>` in any channel the bot can see (or use `/chat`).
4. Optional next steps:
   - Run `/settings apikey set` to add your own OpenRouter / Mistral / ElevenLabs key (BYOK).
   - Run `/admin settings` (as `BOT_OWNER_ID`) to configure runtime model floors, free-tier quotas, and extraction limits.
   - See [Getting Started](guides/getting-started.md) and the [Command Reference](commands.md) for everyday usage.

### Troubleshooting

- **Redis connection timeouts or hangs (`ECONNREFUSED` / IPv6 errors):** Set `REDIS_IP_FAMILY=4` in `.env` (default is `6` for Railway private networking).
- **`api-gateway` fails creating `/data/avatars`:** Set `AVATAR_STORAGE_PATH` to a writable **absolute** path (relative paths are rejected).
- **`bot-client` refuses to boot with `OUTBOUND_DM_ALLOWLIST must be set`:** Either set `NODE_ENV=production` for normal hosting, or set `OUTBOUND_DM_ALLOWLIST=<your-discord-user-id>` when running in development mode.
- **Services fail immediately with missing env vars:** Remember to run `set -a && . ./.env && set +a` before `pnpm start:gateway`, `pnpm start:worker`, `pnpm start:bot`, or `pnpm ops db:deploy`.
- **Slash commands do not appear in Discord:** Run `pnpm --filter @tzurot/bot-client deploy-commands`. Global registration can take up to an hour; set `GUILD_ID` during initial setup for instant updates.
- **Characters reply as the bot instead of custom name/avatar (or fail to post):** Verify the bot has the **Manage Webhooks** permission in that channel.
- **Bot connects but ignores normal messages:** Confirm both **Message Content Intent** and **Server Members Intent** are enabled in the Discord Developer Portal.
- **Bot replies with "Age Verification Required":** First-time age verification happens in an age-restricted (NSFW) channel — `/character create` does not prompt for it. Send one message to the character in an age-restricted channel to verify once; after that, you can chat in regular channels and DMs.

### What the Clean-VM Proof Could Not Cover

The Path 1 setup steps were exercised in a clean Linux VM (`pnpm build`, `pnpm ops db:deploy` against an empty database, `api-gateway` and `ai-worker` health checks, `bot-client` reaching the gateway health check and Redis before stopping at offline DNS, and stopping detached child processes). Five steps could **not** be covered in that offline, tokenless VM proof:

1. **`deploy-commands`** (`pnpm --filter @tzurot/bot-client deploy-commands`)
2. **The real Discord login** (live Discord Gateway authentication)
3. **A live character reply** in Discord
4. **The optional `voice-engine` service**
5. **The first (cold-cache) download of the embedding model** (`Xenova/bge-small-en-v1.5`)

---

## Path 2: Deploying on Railway

Railway hosts each service separately with managed networking, volumes, and automatic deploys from git.

### Service Layout

1. **PostgreSQL** with `pgvector` enabled (`DATABASE_URL`).
2. **Redis** (`REDIS_URL`).
3. **`api-gateway`** (Dockerfile: `services/api-gateway/Dockerfile`) with a persistent volume mounted at `/data/avatars` (matches the default `AVATAR_STORAGE_PATH`).
4. **`ai-worker`** (Dockerfile: `services/ai-worker/Dockerfile`).
5. **`bot-client`** (Dockerfile: `services/bot-client/Dockerfile`).
6. **`voice-engine`** (optional; Dockerfile: `services/voice-engine/Dockerfile`) with a volume at `/app/voices`, wired to `ai-worker` via `VOICE_ENGINE_URL`.

### Key Railway Configuration

- Set **shared variables** so all services receive identical values for `INTERNAL_SERVICE_SECRET` and `API_KEY_ENCRYPTION_KEY` (both required on Railway — services refuse to boot without them).
- Point `GATEWAY_URL` to Railway's internal network address: `http://api-gateway.railway.internal:3000`.
- Leave `REDIS_IP_FAMILY` unset (defaults to `6` for Railway private networking).
- Slash commands register automatically on boot on Railway when `RAILWAY_ENVIRONMENT_NAME` is set.
- Apply migrations before rolling out schema changes (`pnpm ops db:migrate --env dev` or `--env prod --force`).

For the full Railway runbook (watch paths, volume setup, variable management, DB access, and troubleshooting), see [Railway Operations Guide](reference/deployment/RAILWAY_OPERATIONS.md).
