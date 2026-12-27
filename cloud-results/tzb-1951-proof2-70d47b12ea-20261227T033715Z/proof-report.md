# TASK-1951 Proof v2: `docs/self-hosting.md` clean-DB run

Base: `70d47b12ea109e343c68df09d04fb71824736ec4` (branch `cloud-test/tzb-1951-proof2-70d47b12ea-20261227T033715Z`)
Setup: `.claude/cloud/setup.sh` exit 0, no `install FAILED`, `git FAILED`, `MISSING`, or `STILL MISSING` lines.
Usage gate: `cloud-gate: go week=91% stop 98%, test-only`. Guard status: `cloud-guard: allow`.

## 1. Verdict

**PASS (with documented network/token limits)**

- `api-gateway` healthy on a fresh, empty `tzurot_selfhost_proof` database after `pnpm ops db:deploy` exited 0.
- `ai-worker` healthy.
- `bot-client` boot logged `"gatewayUrl":"http://127.0.0.1:3000"` (NOT `localhost`). Config validation, 18 commands loaded, Redis connected, `Gateway is healthy`. It then stopped on `getaddrinfo ENOTFOUND discord.com` (sandbox DNS), as the guide predicts.
- Blockers not exercised, all in "Unproven": Discord login, `deploy-commands`, a live character reply, voice-engine, cold-cache embedding download.

## 2. Commands & Outputs

### Build

`pnpm build` → exit 0, 14/14 tasks successful, 32.1 s. Tail in `build-tail.txt`. The build log also carried an agent-proxy notice for `telemetry.vercel.com:443` (HTTP 403). It did not affect the exit code.

### Migration

`set -a && . ./.env && set +a && pnpm ops db:deploy` → exit 0, "All migrations have been successfully applied", Prisma client generated. Tail in `migrate-tail.txt`.

### api-gateway `:3000/health`

```
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
{"status":"healthy","services":{"redis":true,"queue":true,"avatarStorage":true},"avatars":{"status":"ok","count":0},"timestamp":"2026-12-27T03:39:57.485Z","uptime":757}
```

Up after 3 s.

### ai-worker `:3001/health`

```
HTTP/1.1 200 OK
Content-Type: application/json
{"status":"healthy","memory":true,"worker":true,"timestamp":"2026-12-27T03:40:02.231Z"}
```

Up after 4 s. The guide says a cold embedding download takes 30–60 s; this VM took 4 s in total. See Unproven.

### bot-client (bounded run, `timeout 15`)

- `Configuration:` → `"gatewayUrl":"http://127.0.0.1:3000"`
- `Loading commands` → `"count":18`
- `Redis client ready` (BotRedis and BotClientCacheRedis)
- `Gateway is healthy`
- `Discord egress probe: gateway endpoint unavailable — continuing boot` (warn, `elapsedMs: 15`)
- Stop reason: `getaddrinfo ENOTFOUND discord.com` (`errno -3008`), about 20 ms after the gateway check.
- The process exited on its own with pnpm `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`, exit 1. It did not reach the 15 s `timeout`, so the wrapper's exit code is 1, not 124.

Full boot log in `bot-boot.txt`.

### Stop verification

- `ps -ef | grep '[d]ist/index.js'` showed 2 `sh -c` wrappers and 2 `node dist/index.js` processes (PIDs 1399/1400 gateway, 1527/1528 worker).
- Killed by PID. Re-check: 0 matching processes.
- `curl http://127.0.0.1:3000/health` → `Failed to connect ... port 3000` (curl exit 7).
- `curl http://127.0.0.1:3001/health` → `Failed to connect ... port 3001` (curl exit 7).

### Cleanup

`.env` and `./data/` removed. `git status --short` was empty before results were written.

## 3. Unproven Step(s)

1. `pnpm --filter @tzurot/bot-client deploy-commands`. Needs a real token and `discord.com`. Not run.
2. Real Discord login. Blocked by sandbox DNS (`ENOTFOUND discord.com`). Not reached.
3. Live character reply (guide §10). Needs Discord. Not run.
4. Optional `voice-engine` (guide §9). Not run.
5. Cold-cache embedding download. This VM booted the worker in 4 s, which suggests the model was already cached. The 30–60 s cold path was not exercised.
6. Guide Step 8 "bot-client connects and logs Discord login" is not verifiable here; only the pre-auth path was.

## 4. Guesses & Friction

1. **Session-start context.** The harness injected `CLAUDE.md`, `.claude/rules/*.md`, `CURRENT.md`, and skill lists into my context before I began. I did not `Read` any of them and used none in the procedure. I disclose this because the task said not to read them.
2. **`setup.sh` and `cloud-guard.sh --status`.** I ran these as the task instructed. They are not part of the guide. I read the `setup.sh` log only.
3. **Postgres and pgvector came from setup, not the guide.** Option B says to install `postgresql-16-pgvector` and `redis-server`. Step 0 had already installed them. I did not install anything myself. The `tzurot` role was pre-created by setup, so I skipped the guide's `CREATE ROLE` line, as the task said.
4. **Step 5 `echo` is ambiguous.** `echo "AVATAR_STORAGE_PATH=$PWD/data/avatars"` prints a line but writes nothing. The guide then says to "paste the expanded absolute path". I read it as: write that line into `.env`, and I did it with `sed`. The guide does not say to use `sed`; that was my choice.
5. **Step 3 vs Step 0.** The guide says `pnpm install --frozen-lockfile` then `pnpm build`. Step 0 had already done the install. I ran only `pnpm build`. The task's procedure told me to do so, so this is a deviation I chose to make.
6. **`createdb` vs `psql`.** The guide's Option B uses `createdb -O tzurot tzurot`. I used `psql ... CREATE DATABASE ... OWNER tzurot`, as the task specified.
7. **Health checks.** The guide uses `curl -fsS`. The task said `curl -i -sS`. I used the task's form; I did not use `-f`, so a non-2xx would print a body rather than fail.
8. **Stop procedure.** The guide says to kill the child `node dist/index.js` by PID and not the `pnpm` wrapper. Both `sh -c` wrappers and the `node` children were listed. I killed all four PIDs. The guide does not say whether killing the `sh` wrapper first matters; it did not matter here.
9. **Bounded bot run exit code.** The guide says "watch the logs". The bot does not wait for Discord. It exits on `ENOTFOUND`, so `timeout` returned 1, not 124. The guide describes the stop but not the exit status.
10. **Unlisted warning.** `Discord egress probe: gateway endpoint unavailable — continuing boot` appears in the bot log. The guide does not mention it.
11. **`NODE_ENV` default.** `.env.example` ships `NODE_ENV=development`. The guide tells you to change it to `production`. I did. A reader who skips the guide would hit `OUTBOUND_DM_ALLOWLIST` instead. The guide documents this.
12. **Build proxy notice.** An agent-proxy line for `telemetry.vercel.com` appeared during `pnpm build`. It is not from the guide and did not affect the exit code.
13. **Cold-cache claim.** The guide says the first worker boot downloads the embedding model in 30–60 s. This VM took 4 s. I cannot tell from here whether the model was cached before setup. Treat the 30–60 s figure as unverified for this VM.

No secret values appear in any committed file. Generated hex secrets were written directly into `.env` via `$(openssl rand -hex 32)`, and the committed log tails were scanned for 64-hex and `sk-or-v1-` patterns (no matches).
