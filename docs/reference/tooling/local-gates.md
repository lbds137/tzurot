# Local gates: recovery and low-memory recipes

The constraints behind these recipes live in `.claude/rules/05-tooling.md` § Resource Constraints and § After a branch switch, and this page holds the recipes for when a gate fails or dies.

## Stale build output

- The rebuild rule is in 05. Alternating the checkout between two PR branches leaves `clients`/`conversation-history` dist built from the other branch (symptoms: 155 bot-client files failing `Cannot find package '@tzurot/common-types/schemas/api/<file>'`, ai-worker typecheck missing an export).
- **Schema-divergent branches:** the generated Prisma client (`packages/common-types/src/generated/prisma/`) keeps whichever branch last ran `prisma generate`. Symptoms: component tests failing `The column X does not exist in the current database`, or TS2353 unknown-property errors. After switching: `npx prisma generate && cd packages/common-types && pnpm build`.
- **Hooks read dist, not src.** The pre-commit `codegen:routes` regenerates route clients from BUILT `packages/clients` dist, so a transferred diff that adds a route commits generated `user-client.ts`/`mounts.ts` WITHOUT it, silently. Before committing a transferred diff touching `packages/clients/src/routes/**`: `pnpm --filter @tzurot/clients build`, `pnpm ops codegen:routes`, and compare the route count to the orchestrator's report. In reverse, a pre-push on another branch rebuilds `clients` without this branch's route, and the api-gateway conformance test (`ROUTE_MANIFEST` from dist) fails with "no matching manifest route" until `clients` is rebuilt.
- **Stale dist despite clean-first builds** (dist `.d.ts` shows an old signature while `src/` is right; tsc no-ops via tsbuildinfo): purge cache, dist and tsbuildinfo TOGETHER, then rebuild. Partial remedies each failed.
  ```bash
  safe-clean .turbo                   # turbo 2 caches only here; safe-clean refuses anything but known cache names
  pnpm --filter @tzurot/<pkg> build   # clean-first: the build script removes dist and tsbuildinfo itself
  ```
  Worktrees share the main tree's turbo cache, and a restored `tooling#build` artifact can lack `dist/eslint/` (`ERR_MODULE_NOT_FOUND …/tooling/dist/eslint/index.js`). `--force` isn't durable across commits, so for a worktree that will push more than once: `safe-clean <main>/.turbo <wt>/packages/tooling/.turbo` then `npx turbo run build --filter=@tzurot/tooling --force` (the tooling build is clean-first, so its dist and tsbuildinfo go with it). Package builds stay clean-first (`rm -rf dist tsconfig.tsbuildinfo && tsc`; TASK-489).

## `pnpm quality` in pieces

- **`pnpm quality`:** first warm lint with `NODE_OPTIONS=--max-old-space-size=3072 npx turbo run lint --concurrency=1 --output-logs=errors-only`, then `RESOURCE_PROFILE=low NODE_OPTIONS=--max-old-space-size=3072 pnpm quality`. The NODE_OPTIONS export stays alongside the profile: quality's chain runs children the wrapper doesn't front (depcruise, cpd, knip:dead), so the cap must reach the whole chain; `knip` itself is the second OOM site and the lint warm-up doesn't protect it. If the chain still dies, run it in four sequential pieces with the cap exported: (1) lint, format:check, both `codegen:*` `--check`, topology:check; (2) knip; (3) knip:dead, cpd, `ops cpd:check`, `ops test:audit`, depcruise; (4) typecheck, typecheck:spec, backlog:lint and the `guard:*` commands. Read `package.json` `scripts.quality` for the current composition, and say plainly in the report that the pieces were run rather than implying the one command passed.

## Full test suite after a memory kill

- **Full test suite:** after one watchdog kill of `pnpm test`/`test:low-mem`, go straight to the per-package loop: `for p in common-types api-gateway ai-worker bot-client tooling; do pnpm --filter @tzurot/$p test --run --maxWorkers=1; done`. pnpm 10 forwards a literal `--` to vitest, which drops every flag and path arg after it on both `"vitest"` and `"vitest run"` scripts; `--run` prevents watch mode on non-tooling packages in an interactive terminal (non-TTY agent shells already run once), and the same no-`--` form handles both `--maxWorkers=1` and scoped path args: `pnpm --filter @tzurot/<pkg> test --run --maxWorkers=1 [path]`. Cap workers with `--maxWorkers=1` — since the low profile itself runs vitest at 2, the post-kill fallback must lower the knob the killed run used, or it is not a lower-memory path (one package at a time is no longer lighter by itself: turbo already runs at concurrency 1). Never `--poolOptions.forks.maxForks` (vitest's CAC rejects it). Root `pnpm test` runs through the resource-profile wrapper (`packages/tooling/src/resource/exec.ts`), which resolves `RESOURCE_PROFILE`/`LOW_RESOURCE_MODE` first, else auto (CI → full, ≤16 GiB → low, ≤4 CPUs → cloud, else full; `low` on the Deck), and caps turbo concurrency and vitest workers (Stryker configs read the same resolver); `pnpm test:low-mem` pins the low profile (`docs/reference/tooling/resource-profiles.md`).

## Pre-push first-attempt flake

- **Pre-push first-attempt flake** (bare `husky - pre-push script failed (code 1)`): retry once; if it persists, lower a knob BELOW the auto-resolved profile in the SHELL for that push: `VITEST_MAX_WORKERS=1 git push` (and/or a tighter `NODE_OPTIONS` heap exported the same way) — shell-env knobs DO override the table, while `.env` knob values for these keys are deliberately ignored (`preDotenvEnv.ts`), so `RESOURCE_PROFILE=low` in `.env` stays a no-op wherever auto already resolves low (that key IS read from `.env`). The ai-worker full-run flake isn't cured by the profile or the worker cap: run `pnpm --filter @tzurot/ai-worker test --run` alone, and if green, rerun the full suite once.

## Reading a lockup

- **Before blaming the agents for a lockup,** read `journalctl -k -o cat` and rank the OOM dump's `[pid]` rows by rss+swapents×4KB, and ask what else was open. The last measured lockup was a browser at a 7.6 GB peak with zero node processes in the dump.
