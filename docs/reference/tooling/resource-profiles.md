# Resource Profiles

One resolver derives every concurrency/heap knob from ONE profile with an
auto-on rule, so the paths that OOM the Deck throttle by default instead of
depending on a hand-exported flag. Implementation:
`packages/tooling/src/resource/profile.ts` (pure) + `envFile.ts` (key-scoped
.env read) + `exec.ts` (the wrapper the root scripts call) + `spawnEnv.ts`
(the shared resolve-and-layer step the wrapper and the ops runners use) and
`vitestProfile.ts` (the root vitest config's entry) and `strykerProfile.ts`
(the per-package Stryker configs' entry).

## Input precedence (first match wins)

1. `RESOURCE_PROFILE` in the process env: `low` / `cloud` / `full`
   (case-insensitive); `auto` or empty continues; anything else is rejected
   with the valid values named.
2. `LOW_RESOURCE_MODE` in the process env: `1/true/yes/on` -> low;
   `0/false/no/off` -> full (the explicit opt-out of the auto rule); empty
   continues; anything else is rejected.
3. The same two keys from the `.env` layer, same parsing. `readEnvFileValues`
   reads ONLY these keys (never the whole file into the environment) and
   falls back per key to the main checkout's `.env` for linked worktrees.
   This reader is the canonical parser of the two keys (the pre-push hook
   resolves through `pnpm ops resource:env`, which reads `.env` here): last
   line wins, CR stripped, an inline ` #` comment outside a quoting state
   truncated (a ` #` inside a quoted value stays), whitespace trimmed, one
   quote layer removed, empty reads as unset.
4. The auto rule — `CI` truthy (non-empty, not `false`/`0`) -> full,
   trigger `CI`; `<= 16 GiB` total memory -> low (checked BEFORE the cpu
   count, so a 4-cpu/8 GiB machine is low, not cloud); else `<= 4` cpus ->
   cloud; else full. Triggers name the measured values (memory to one
   decimal GiB). Memory is `min(os.totalmem(), process.constrainedMemory())`,
   so a container with a cgroup memory limit is judged by that limit. A CFS
   cpu quota (`docker --cpus=N`) is NOT seen: `availableParallelism()`
   follows CPU affinity only, so such a container should set
   `RESOURCE_PROFILE` explicitly.

The `<= 16 GiB` bound deliberately includes 16 GiB machines: the Deck reports
14.45 GiB and a 16 GiB laptop reports just under 16, so both resolve low.

Vitest runs read the `.env` layer inside the root `vitest.config.ts` itself
(via `vitestProfile.ts`): every run that loads that config — wrapped or not,
including a bare `vitest`, `pnpm --filter <pkg> test`, and unwrapped turbo
test tasks — anchors the key-scoped read on the config file's own directory
(never `process.cwd()`: turbo runs package tasks from the package directory),
falling back per key to the main checkout's `.env` for linked worktrees.
Unwrapped turbo runs (`dev`, a bare `turbo run ...`) still get no turbo
concurrency cap: nothing exports `TURBO_CONCURRENCY` for them.

Once a layer matches, lower layers are not consulted (or validated). An
invalid value in a consulted layer throws a `UsageError` naming the valid
values; the exec wrapper prints it and exits 2 before spawning anything, and
the ops runners (`dev:focus` and its shortcuts, `dev:test-summary`) let it reach cli.ts's
`reportUsageError`, which exits 1.

## Knob table

Exported as `PROFILE_KNOBS` in profile.ts — the single source:

| Profile | TURBO_CONCURRENCY       | VITEST_MAX_WORKERS | STRYKER_CONCURRENCY | NODE_OPTIONS heap           |
| ------- | ----------------------- | ------------------ | ------------------- | --------------------------- |
| low     | 1                       | 2                  | 2                   | `--max-old-space-size=3072` |
| cloud   | 2                       | 2                  | 2                   | (none)                      |
| full    | (unset = turbo default) | 3                  | 4                   | (none)                      |

Measured on the Deck (2026-11-27, PR 2823): low `vitest 1 → 2` cut the full
suite 1254.7 s → 845.5 s. Memory under the shipped 2-worker profile, measured
on the heaviest package (bot-client, 490 files / 8710 tests, run green in
223 s): peak process-tree RSS ≈ 812 MB (sampler summing VmRSS+VmSwap over the
job's cgroup at 1 s granularity; worker-thread tids can double-count shared
resident pages, so this is an upper bound) and 0 OOM kernel events in the run
window — the heap cap is per-isolate (probed: `--max-old-space-size` applies
to each `worker_threads` isolate, so the worst case is ~2 × the per-isolate
limit plus the main thread), and the suite stays an order of magnitude under
the Deck's envelope.

Explicit per-knob env wins over the table: `TURBO_CONCURRENCY` accepts a
positive integer or turbo's percentage form (`50%` passes through verbatim);
`VITEST_MAX_WORKERS` and `STRYKER_CONCURRENCY` take a positive integer. The
integer forms (those two knobs, and turbo's integer form) accept plain decimal
digits only, leading zeros included (`05` is 5). Whitespace-padded, hex (`0x4`),
exponent (`1e1`) and above-`Number.MAX_SAFE_INTEGER` values are rejected. An
existing `--max-old-space-size` inside NODE_OPTIONS wins over the heap knob,
which is then not exported.

## Exported env

`buildProfileEnv` returns the additions the wrapper exports on top of the
inherited environment: `RESOURCE_PROFILE=<resolved>` (children resolve identically
without re-reading .env), `VITEST_MAX_WORKERS=<n>`, `STRYKER_CONCURRENCY=<n>`
(always, like `VITEST_MAX_WORKERS`), `TURBO_CONCURRENCY=<n>` when the
profile sets one (turbo also reads it natively as `--concurrency`), and
`NODE_OPTIONS="<existing> --max-old-space-size=<n>"` when the low profile's
heap applies and no cap is present yet.

## Turbo repos: pass-through env is REQUIRED

turbo 2 runs tasks in strict env mode — a task process sees only what
turbo.json allows, which is why a shell-exported `LOW_RESOURCE_MODE` never reached
the previous vitest throttle (probed: the flag arrives empty while NODE_OPTIONS
arrives). Add the keys to `globalPassThroughEnv` — NOT `env`/`globalEnv`, which
would enter the task hash:

```json
"globalPassThroughEnv": ["NODE_COMPILE_CACHE", "RESOURCE_PROFILE", "LOW_RESOURCE_MODE", "VITEST_MAX_WORKERS"]
```

Pass-through keys are hash-neutral by turbo's design; probed for
`LOW_RESOURCE_MODE` on `@tzurot/identity#test` (turbo 2.11.13), whose task hash
was identical with the key set and unset. `TURBO_CONCURRENCY` is also read
natively by turbo (`--concurrency`); an invalid value is a turbo flag error,
which doubles as a positive control that the key is live.

## CI behaviour

CI sets `CI=true`, so the auto rule resolves full and the wrapper exports
`VITEST_MAX_WORKERS=3` and `STRYKER_CONCURRENCY=4` with no turbo-concurrency or
heap additions — CI's vitest behaviour is unchanged. CI's coverage step runs
`pnpm turbo run test:coverage` unwrapped and still resolves full: `CI` reaches
the vitest process under an unwrapped turbo run (driver-probed), and the root
config resolves from it. CI's mutation job pins `STRYKER_CONCURRENCY: '4'`
explicitly, which wins over the table. Different CI numbers: export the
explicit knob env, which wins over the table.

## Commands

`pnpm ops resource:env` prints the resolved profile + eval-able exports
(`--format json` for the structured form) for consumers that cannot route
through the wrapper. Root scripts `build`, `lint`, `lint:errors`, `test`,
`test:coverage`, `test:failures`, `lint:fix`, `typecheck`, `typecheck:spec`,
`knip` run through the wrapper; `quality` inherits the wrapping through those
scripts. `test:low-mem` pins `RESOURCE_PROFILE=low` through the wrapper, so its
heap is the low profile's 3072 — one value, per TASK-1066. The `focus:*`
scripts (`dev:lint`, `dev:test`, `dev:focus build`, `dev:typecheck`, all through
focus-runner.ts) and `test:summary` (`dev:test-summary`) resolve the profile
in-process, with the same inputs as the wrapper (including the key-scoped .env
read), and hand the additions to their turbo spawn. `dev` stays unwrapped on
purpose:
its persistent tasks must all run at once, so a concurrency cap below their
count is wrong for it. `pnpm ops resource:env` and those ops runners run after
`cli.ts` has loaded the whole `.env` into process.env, so they resolve against
a pre-dotenv snapshot of the profile and knob keys (`RESOURCE_PROFILE`,
`LOW_RESOURCE_MODE`, `TURBO_CONCURRENCY`, `VITEST_MAX_WORKERS`,
`STRYKER_CONCURRENCY`, `NODE_OPTIONS`;
`resource/preDotenvEnv.ts`): a shell-exported value still outranks `.env`, as
in § Input precedence. The wrapper reads only the two profile keys from `.env`.

An unrecognised `LOW_RESOURCE_MODE` or `RESOURCE_PROFILE` value is a
`UsageError` at vitest config load (every vitest run) and, on a push, from the
hook's resolver call.

`.husky/pre-push` evals `pnpm ops resource:env --format sh` BEFORE its own
`export CI=true` — ordering is the contract: a truthy CI resolves full, so
exporting it first would disable the throttle on every local push. The eval'd
exports become the hook's env (child vitest runs under turbo resolve
identically), the resolver's profile line is echoed, and `--concurrency` is
passed to turbo from the eval'd `TURBO_CONCURRENCY` when one applies. An
explicit `RESOURCE_PROFILE=full` (env or `.env`) exports no turbo-concurrency
or heap knob (vitest stays at the full table value) — that is the opt-out.

## Stryker

The per-package `stryker.config.mjs` files resolve `concurrency` through
`strykerProfile.ts`, the same way the root vitest config resolves
`maxWorkers`. A `.mjs` config is plain Node ESM and cannot import the `.js`-specifier
TypeScript sources, so each config loads that module with `tsImport` from
`tsx/esm/api`, and the repo root is derived from the config file's own
location, never `process.cwd()`. The `.env` layer applies (key-scoped read,
per-key fallback to the main checkout), and an explicit `STRYKER_CONCURRENCY`
wins over the table. Each config logs one profile line to stderr when it
loads.

The five package configs import `tsx/esm/api` resolved from the root
`node_modules` (only the root `package.json` declares `tsx`) and reach
`strykerProfile.ts` through a relative `../tooling/src/…` path, so neither
dependency appears in the package manifests, and by a read of
`.dependency-cruiser.cjs` and `turbo.json` (not runtime-probed) neither appears
in depcruise or turbo's task graph.

Stryker's `concurrency` is the whole mutation-run parallelism: the
`@stryker-mutator/vitest-runner` forces one vitest worker per test runner
(read from its 10.1.1 source, `maxWorkers: 1`; not runtime-probed), so
the root config's worker count does not multiply inside a Stryker run. The heap
knob is NOT applied to Stryker runs, since nothing exports `NODE_OPTIONS` on
that path. `pnpm ops test:mutation-scoped` inherits the resolution because its
generated config spreads the package config.

Loading a stryker config throws `UsageError` on an invalid `RESOURCE_PROFILE` or
`STRYKER_CONCURRENCY`; knip's Stryker plugin loads these configs, so the same
bad value also fails `pnpm knip` and `pnpm quality`, as the root
`vitest.config.ts` already does. Because knip's Stryker plugin loads the
configs, `pnpm knip` and `pnpm quality` also print one `resource profile: …`
stderr line per config; those lines are informational, not knip findings. When
the local `.env` lacks either profile key, each config load may also spawn
`git rev-parse` to find the main checkout's `.env` (`readEnvFileValues` in
`envFile.ts`; skipped when both keys are found locally).
`pnpm ops test:mutation-scoped` hands Stryker the profile keys with their
pre-dotenv (shell) values, so a `.env` knob value is ignored there as it is for
the other wrapped commands.
