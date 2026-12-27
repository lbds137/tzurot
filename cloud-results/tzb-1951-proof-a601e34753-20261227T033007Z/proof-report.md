# TASK-1951 self-hosting proof: `docs/self-hosting.md` (Path 1, Option B)

Run branch: `cloud-test/tzb-1951-proof-a601e34753-20261227T033007Z`
Base: `a601e34753634a9994f89aabf7cc70b10013d726` (see `head.txt`)
Host: `vm` (4 cores, Ubuntu 24.04.5), placement guard passed (not `steamdeck`, not `/home/deck`).

## 1. Verdict

**FAIL on the `bot-client` criterion. Everything before it passed.**

- Migrations on an empty `tzurot_selfhost_proof` database: PASS (exit 0).
- `api-gateway` health, `http://127.0.0.1:3000/health`: PASS (HTTP 200, `"status":"healthy"`).
- `ai-worker` health, `http://127.0.0.1:3001/health`: PASS (HTTP 200, `"status":"healthy"`).
- `bot-client`: config validation passed and the gateway health check inside its boot succeeded. It then stopped at `getaddrinfo ENOTFOUND discord.com` (DNS), **not** at Discord token rejection. The run never reached a Discord login attempt, so the expected "dummy token rejected" outcome was not observed. Because the stop reason differs from the procedure's criterion, the verdict is FAIL on that criterion.

The blocker is the sandbox network: `discord.com` does not resolve from this VM. This is an environment limit, not a guide defect, but it means the bot step is not proven here.

## 2. Commands and outputs

### Placement, base, gate, guard

- `hostname; nproc; pwd` → `vm`, `4`, `/home/user/tzurot`.
- Branch created at `a601e34753634a9994f89aabf7cc70b10013d726` (commit exists).
- Usage gate: digest check `OK`, `bash cloud-gate.sh --class test-only` → `cloud-gate: go week=91% stop 98%, test-only`, exit 0.
- `cloud-guard.sh --status` → `cloud-guard: allow`, exit 0.

### Step 0 setup

- `CLOUD_SETUP_VM=1 bash .claude/cloud/setup.sh` → `setup_rc=0`. No `install FAILED`, `git FAILED`, `MISSING`, or `STILL MISSING` lines. Full log: `cloud-setup.out.txt`.

### Reset

- `.env` from setup removed. `DROP`/`CREATE DATABASE tzurot_selfhost_proof OWNER tzurot`, then `CREATE EXTENSION vector, citext` succeeded.

### Build (guide step 3)

- `pnpm build` → 14/14 tasks successful, exit 0 (23.3 s). Three `telemetry.vercel.com` connections were refused by the agent proxy during the build; unrelated to the product build.

### `.env` (guide step 5)

- `cp .env.example .env`, then set (dummy or generated values only): `DISCORD_TOKEN=dummy_unproven_token`, `DISCORD_CLIENT_ID=100000000000000000`, `BOT_OWNER_ID=100000000000000000`, `GUILD_ID=` (blank), `API_GATEWAY_URL=http://127.0.0.1:3000`, `AVATAR_STORAGE_PATH=/tmp/tzurot-proof-avatars`, `INTERNAL_SERVICE_SECRET` and `API_KEY_ENCRYPTION_KEY` (each `openssl rand -hex 32`, 64 hex chars, not printed), `REDIS_URL=redis://127.0.0.1:6379`, `REDIS_IP_FAMILY=4`, `OPENROUTER_API_KEY=sk-or-v1-dummy`, `DATABASE_URL=postgresql://tzurot:tzurot@127.0.0.1:5432/tzurot_selfhost_proof`, `NODE_ENV=production`, `PORT=3001`.

### Migrations (guide step 6)

- `set -a && . ./.env && set +a && pnpm ops db:deploy` → exit 0. Tail: `All migrations have been successfully applied.` then `Migration completed successfully`. Full tail: `proof-migrate.tail.txt`.

### api-gateway (guide step 8.1)

- Started under `nohup`, healthy after 3 s.
- Final `curl -i http://127.0.0.1:3000/health`:
  ```
  HTTP/1.1 200 OK
  {"status":"healthy","services":{"redis":true,"queue":true,"avatarStorage":true},"avatars":{"status":"ok","count":0},"timestamp":"2026-12-27T03:32:45.100Z","uptime":19990}
  ```

### ai-worker (guide step 8.2)

- Started under `nohup`, healthy after 3 s. Log shows `Worker ready`, `Pre-loading embedding model...`, `Service initialized successfully`, `Pgvector Memory Adapter initialized ... embeddingDimension 384`.
- Final `curl -i http://127.0.0.1:3001/health`:
  ```
  HTTP/1.1 200 OK
  {"status":"healthy","memory":true,"worker":true,"timestamp":"2026-12-27T03:32:45.113Z"}
  ```

### bot-client (guide step 8.3), bounded 15 s

- `timeout 15 bash -c '... pnpm start:bot'` → exit 1 at about 0.4 s, **before** the timeout fired.
- Config path reached: `Configuration:` (`gatewayUrl: http://localhost:3000`), `Slash-command auto-registration is off outside Railway`, 18 commands loaded, Redis connected, cache invalidation subscribed, `Gateway is healthy`.
- Then: `Discord egress probe: gateway endpoint unavailable — continuing boot` (warn), then discord.js preparing to connect, then:
  ```
  {"level":50,... "err":{"message":"getaddrinfo ENOTFOUND discord.com","code":"ENOTFOUND","hostname":"discord.com"},"msg":"Failed to start bot"}
  ```
- Excerpt saved in `proof-bot.log.tail.txt`.

### Cleanup

- Both services stopped by PID. Verified: `curl` to 3000 and 3001 returns connection refused (exit 7).
- `.env` removed. `./data/` (created per guide step 5) removed.
- `git status --short` clean before the results commit.

## 3. Unproven steps

- **Real Discord login** (bot-client): not reached. Blocked by DNS for `discord.com` in this sandbox, and no real token is used.
- **`pnpm --filter @tzurot/bot-client deploy-commands`** (guide step 7): not run. Requires Discord API access and a real token.
- **Live character reply in Discord** (guide step 10): not run.
- **Optional `voice-engine`** (guide step 9): not run.
- **Cold first boot of `ai-worker`** (the guide's 30–60 s model download): not observed. The embedding model loaded within about 0.3 s, which implies a warm local cache from earlier setup. A cold-cache boot is unproven here.

## 4. Guesses and friction

1. **`CREATE ROLE` password mismatch.** Guide Option B uses `tzurot_dev_password`; the VM role was created by setup with password `tzurot`. I used the task-specified `tzurot:tzurot` in `DATABASE_URL`. The guide's example URLs and its role command disagree.
2. **`mkdir -p ./data/avatars` vs. absolute `AVATAR_STORAGE_PATH`.** Guide step 5 says to create `./data/avatars`, while its own table says `AVATAR_STORAGE_PATH` must be absolute and relative paths are rejected. I created both (relative because the guide said so, `/tmp/tzurot-proof-avatars` because the task specified it) and used only the `/tmp` path. The guide does not say which one to use.
3. **`GUILD_ID` placeholder.** `.env.example` ships `GUILD_ID=your_test_guild_id`. The guide says "omit for global", but does not say to clear the placeholder. I blanked it.
4. **Placeholder values in `.env.example`.** `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `BOT_OWNER_ID`, `OPENROUTER_API_KEY`, `REDIS_URL`, and `DATABASE_URL` are placeholders. `API_KEY_ENCRYPTION_KEY` is commented out, though the guide lists it as "Recommended". I uncommented it. `REDIS_IP_FAMILY=4` is commented out, and the guide's table says "Yes on IPv4-only hosts". I uncommented it. Each was a judgment call.
5. **Bot-client network prerequisite not in the guide.** The guide says to watch for "Discord login completing" but does not mention that `discord.com` must resolve, or what a dummy token does. In this sandbox, boot stopped at DNS. This is why the bot criterion failed.
6. **Expected dummy-token rejection did not occur.** The procedure expected `bot-client` to stop at token auth. It stopped earlier, at DNS.
7. **Embedding model load time.** The guide says the first `ai-worker` boot takes 30–60 s for the model download. Here it was ready in about 3 s. I did not verify a cold cache, so the guide's timing could not be checked.
8. **Stopping services is not documented.** The guide has no stop instructions. Killing the `pnpm start:*` PIDs left the child `sh` and `node dist/index.js` processes running, reparented to PID 1, and the endpoints kept answering. I needed three passes, killing the `sh` wrappers and then the node processes by PID, before connection refused.
9. **`pnpm ops db:deploy` regenerates the Prisma client** into `packages/common-types/src/generated`. The guide does not mention this side effect. The tree was still clean in `git status`, so the output is gitignored.
10. **Health `uptime` looks wrong.** The gateway reported `uptime: 1152` at its first check, about 3 s after start, and `19990` about 20 s later. I did not investigate the cause.
11. **Read outside the guide.** The guide directed reading `.env.example`, and I read it. CLAUDE.md and `.claude/rules/*` were already injected into my context at session start (before I began this run); I did not open them myself. I did run `.claude/cloud/setup.sh` and `.claude/hooks/cloud-guard.sh` because the procedure required them. I did not read any source file or README.
12. **Process model.** The guide says to run each service in its own terminal, or under systemd/tmux. I used `nohup` background processes, which the procedure specified.

No other guesses beyond these.
