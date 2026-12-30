# Tooling Reference

## Essential Commands

Beyond `CLAUDE.md` § Commands: `pnpm lint` / `pnpm lint:errors` (errors only),
`pnpm depcruise` (architecture boundaries), `pnpm knip` (unused
code/exports/deps), `pnpm knip:dead` (files only imported by their own tests),
and `pnpm focus:lint` / `pnpm focus:test` (changed packages only).

**Two local gate caches are shaped for correctness, not speed.** `pnpm
depcruise` runs **uncached** by design — its content cache reported stale
results in both directions, so `.dependency-cruiser.cjs` carries no `cache`
block; don't add one back. `turbo run lint` hashes the root `eslint.config.js`
through `$TURBO_ROOT$`, so an ESLint **rule** change invalidates every lint
task; the custom rule sources under `packages/tooling/src/eslint/` reach the
hash via the `@tzurot/tooling#build` dependency and need no entry of their own.

### After a branch switch, and stale dist

- **After every branch switch in the main tree**, run `pnpm --filter "./packages/**" build` (~1 min) before any gate, not just common-types. When the two branches' Prisma schemas differ, run `npx prisma generate` first. After ANY common-types edit, `pnpm --filter @tzurot/common-types build` before dependent tests.
- A new constant read from stale dist is `undefined`, so `size >= undefined` silently no-ops while the suite stays green; assert new limits through the constant, never a hardcoded copy.
- **Hooks read dist, not src.** Before committing a transferred diff touching `packages/clients/src/routes/**`: `pnpm --filter @tzurot/clients build`, `pnpm ops codegen:routes`, and compare the route count to the orchestrator's report; skipping this commits generated clients without the new route, silently. After codegen, build `@tzurot/clients` **again** before dependents typecheck: build, `pnpm ops codegen:routes`, build, then typecheck the dependents. Without the second build they are checked against the old output, and only the full pre-push build fails.
- Query parameters are strings on the wire. A manifest `z.boolean()` answers 400 to `'true'`, and `z.coerce.boolean()` turns `'false'` into true. Use `z.preprocess((v) => (typeof v === 'boolean' ? v : v === 'true'), z.boolean())` (absent → false; handle `undefined` explicitly if a route must distinguish missing from false), and give the route test a string case.
- **Suspect stale build output** on a missing export, `Cannot find package '@tzurot/…'`, `The column X does not exist`, TS2353 unknown-property errors after a branch switch, "no matching manifest route", `ERR_MODULE_NOT_FOUND …/tooling/dist/eslint/index.js`, or an old signature in `dist`. Fix per symptom: [`local-gates.md`](../../docs/reference/tooling/local-gates.md) § Stale build output.

## Resource Constraints (CRITICAL)

The Deck (~14 GB RAM) OOM-kills the IDE and Claude Code under heavy commands.

- **At most ONE gate-running unit at a time, across agents:** one live worktree dispatch OR main-tree gates, never both. Pre-staging the next unit means writing specs, not dispatching. Each bare worktree is a full `pnpm install` + build.
- **Commit before any heavy command.**
- Never run heavy commands in parallel (`pnpm test`, `test:component`, `quality`, `typecheck`). Never run `pnpm test:int` locally; CI is its gate.
- Run heavy gates in the FOREGROUND, in ≤10-minute chunks; background runs get killed by the harness memory stop.
- **`pnpm quality`:** first warm lint with `NODE_OPTIONS=--max-old-space-size=3072 npx turbo run lint --concurrency=1 --output-logs=errors-only`, then `RESOURCE_PROFILE=low NODE_OPTIONS=--max-old-space-size=3072 pnpm quality`. If the chain still dies, run it in four pieces (`local-gates.md` § `pnpm quality` in pieces) and say plainly in the report that the pieces were run.
- **Tests:** `pnpm --filter @tzurot/<pkg> test --run --maxWorkers=1 [path]`. Never pass `--` (pnpm 10 forwards it and vitest drops every flag and path after it), never `--poolOptions.forks.maxForks`. After one watchdog kill of `pnpm test`/`test:low-mem`, go straight to the per-package loop (`local-gates.md` § Full test suite after a memory kill). An ai-worker failure seen only in a full run: rerun that package alone (`local-gates.md` § Pre-push first-attempt flake).
- **Pre-push first-attempt flake** (bare `husky - pre-push script failed (code 1)`): retry once; if it persists, `VITEST_MAX_WORKERS=1 git push`. More: `local-gates.md` § Pre-push first-attempt flake.
- **Capture exit codes directly:** `cmd > log 2>&1; echo EXIT=$?`, never `| tee log; echo $?` (that reports tee's status), and send full-run output to a file so the failing test name survives.
- **Before blaming the agents for a lockup,** read the kernel OOM dump (`local-gates.md` § Reading a lockup).

## Ops CLI (`pnpm ops`)

**Every command, with its flags and examples:
[`OPS_CLI_REFERENCE.md`](../../docs/reference/tooling/OPS_CLI_REFERENCE.md).**
`pnpm ops guard:ops-doc` fails CI when a registered command has no row there,
so the reference cannot lag the CLI. This section keeps only the
decision-point triggers — when to reach for a command, and what never to do
with one.

**Permission rules match the start of the command.** Run `pnpm ops …` bare: no `pnpm -s ops`, no `cd … &&`, no `NODE_PATH=` in front. Resolve a module inside the script instead. `release:premigrate` and `db:safe-migrate` sit under `autoMode.soft_deny`, so they need the owner even when `pnpm ops *` is allowed. When an `--env prod` command is blocked, name the block once and hand the command over. The tooling-internals commands — Xray, the mutation / test-audit /
CPD ratchets, guards and hook probes, backlog lint, audit-tool infrastructure,
model-call routing — live in `08-tooling-internals.md`; which paths load it is
that file's `paths:` frontmatter.

### GitHub (Use instead of broken `gh pr edit`)

`gh pr edit` is broken — use `pnpm ops gh:pr-edit`. The three read commands
(`gh:pr-info`, `gh:pr-reviews`, `gh:pr-comments`) are the review-fetch step of
§ PR Monitoring below, and `pnpm ops gh:ci-gate` is its wait step.

### Secret Rotation

Never rotate `API_KEY_ENCRYPTION_KEY` by hand-replacing the variable — always
the staged command, `pnpm ops secrets:rotate-byok --env prod --stage 1|2|3`
(stage, reencrypt, finalize; dual-key window in
`common-types/utils/encryption.ts`). Intervals: BYOK 180d, others 365d; a
daily bot-client check nags the owner channel when one lapses.

Rotating any other shared service secret is `pnpm ops secrets:rotate-env
--env <env> --name <KEY>`, never the dashboard. For a name whose verifier
dual-accepts `<KEY>_PREVIOUS` (`INTERNAL_SERVICE_SECRET`) `--stage 1|2|3` is
REQUIRED; stage semantics and the single-shot 401 window:
`OPS_CLI_REFERENCE.md` § Secrets Commands.

### Security Advisories

`pnpm ops security:advisories` classifies each open Dependabot advisory by how it can be fixed. **Decision-point trigger:** the release security-preflight (`/tzurot-git-workflow` § Release) — ride the fixable ones into the release. Scope definitions: `OPS_CLI_REFERENCE.md`, below the `security:advisories` rows.

### Gate and count traps

- A unit that adds a column or a job type lists the api-gateway component tier (sync column guard) and `pnpm --filter @tzurot/tooling build` (job-type topology map, and tooling's only tsc pass) among its gates. A text-pinned SQL string needs a live dev dry run before the PR opens.
- `release:range` counts dependency groups and root-config chores as runtime; hand counts that exclude them under-read the backstop trigger.
- Classify runtime commits with a POSITIVE path pattern: `^(services/|packages/(common-types|identity|clients|embeddings|cache-invalidation|config-resolver|conversation-history)/|prisma/)`. A negative-exclusion regex once reported 0 runtime commits for a release that shipped nine.
- `git status --porcelain` quotes any path with a space (every tracker filename), so whole-tree counts use `-z`. A line-oriented grep for import consumers is blind to multi-line imports; positive-control it.
- Design-doc prose describing code outlives the code change by about one merge. Sweep it at the close-out of the PR that changed the mechanism.
- A red `cpd:check` is never fixed by `cpd:update-baseline`: extract, confirm skeleton-shape uniformity, or fix the filter (`02-code-standards.md` § Duplication, Helpers, and the CPD Ratchet).
- A NEW dependency is pinned to latest stable: `pnpm view <pkg> version` before `pnpm add`.
- `pnpm ops worktree:transfer --base` wants the main tree's current HEAD (`git rev-parse HEAD`), not the commit the dispatch named. An old one is refused with `base-unchanged`.
- `pnpm why` can crash with "Cannot read properties of undefined (reading 'resolution')" (pnpm 10.30.3). Read the parent from `pnpm-lock.yaml` instead: `awk '/^  [^ ].*:$/{h=$0} /^[[:space:]]+<name>: /{print h" -> "$0}' pnpm-lock.yaml`.

## Git Workflow

**Procedures**: See `/tzurot-git-workflow` skill for commit, PR, rebase, and release procedures.

### Commit Message Format

`type(scope): subject`, a body saying what and why, then the generated-with line and the `Co-Authored-By:` trailer (the heredoc template: `/tzurot-git-workflow` § 2. Create Commit).

**Types:** `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`, `debug` (+ standard `build`, `ci`, `revert`, `style`; every valid type is also a valid branch prefix)
**Scopes:** every `packages/` + `services/` directory name (generated), plus `tests` and the static root set — `backlog`, `ci`, `deps`, `docs`, `hooks`, `husky`, `legal`, `prisma`, `repo`, `rules`, `skills`. Source of truth is `allScopes` in `commitlint.config.cjs`; read it rather than trusting a list here.

**Commitlint gotchas** (the hook catches these, but every trip costs a retry): the **full header must be ≤100 chars** (`header-max-length` — the most-tripped rule in practice; count before writing a long subject), the subject must start **lowercase** (`subject-case`), and the scope must be in the configured enum **or omitted entirely** — an unknown scope is rejected, no scope is fine.

#### The `debug` type

`debug` = temporary diagnostic instrumentation in a production path, added to
confirm a bug's runtime behaviour and removed in a cleanup PR — use it for BOTH
the add and the remove. Permanent observability is `feat`: the distinction is
lifecycle. `git log --grep '^debug[:(]' origin/develop..HEAD` surfaces
instrumentation still live on a branch (empty = clean); `pnpm ops
dev:stale-debug` (weekly `ops health`) catches older forgotten scaffolding.

When a `fix`/`feat` commit removes a probe instead of a dedicated `debug:`
remove commit, it carries the trailer `Retires-debug: <sha>` (one SHA per line)
so `dev:stale-debug` stops tracking it. Git parses trailers from the FINAL
paragraph only, so the line goes beside `Co-Authored-By`, below the
generated-with line (probe: `git log -1 --format=%B | git interpret-trailers
--parse`).

### PR Monitoring (automatic — do not wait to be asked)

**Whenever you create a PR or push commits to an open PR, arm a `Monitor` that waits for CI to finish and then reports on new reviewer comments.** Don't wait for the user to ask whether CI passed or whether a review landed. Verify the push landed first (the `-> branch` ref-update line, or `git status -sb` in-sync) — a monitor on a push that never landed reports a stale run as fresh.

**One monitor per PR: `TaskStop` this PR's previous monitor before arming a
new one** (a release PR alongside a feature PR keeps one each) — the reporting
half is not SHA-pinned, so a stale watcher reports current state under an older
push's label. **If the id is gone** (compaction): `TaskList` cannot enumerate
monitors, so `TaskStop` the `task-id` carried by the next event that fires for
a PR already reported at this SHA.

Arm the Monitor with this as its `command`, **substitution included** — copy it verbatim and only replace `N` with the PR number; never transcribe the SHA by hand:

```bash
pnpm -C "$(git rev-parse --show-toplevel)" ops gh:ci-gate N --sha $(git rev-parse HEAD)
```

Pass `timeout_ms: 1800000` (30 min) and `persistent: false`. **The `false` is a deliberate departure from the Monitor tool's own guidance — don't "correct" it back**: `TaskList` cannot see a watcher, so its own timeout is the only thing bounding it. If it expires, re-arm. **Arm it immediately, from the checkout that holds the branch** — the substitution resolves when the Monitor executes, and a branch hop or a foreign shell cwd resolves a different `HEAD`. **Wait on the gate (`gh:ci-gate`), never on a `sleep` or a hand-written poll loop** — both were measured emitting a premature `CI_COMPLETE` (outcome table: `pr-monitoring.md` § Outcomes).

**This invocation is duplicated in three places on purpose** — here, the hook heredoc, and `/tzurot-git-workflow`. `pnpm ops guard:monitor-command` fails CI if the copies diverge, so change all three.

**When the monitor fires**, read WHICH sentinel printed before anything else — only `CI_COMPLETE` means CI finished. Then, in order:

- Every other outcome (timeout, startup failure: `gh run rerun` first, missing review run, the Monitor's own timeout) means re-arm or re-query; the full outcome table is in [`pr-monitoring.md`](../../docs/reference/tooling/pr-monitoring.md). A bare `exit 1` from the Monitor script can be cosmetic — `fixup-check` is red on purpose on fixup branches — so read the event stream for the sentinel rather than assuming failure.
- Fetch new reviewer feedback from all three read commands above and report CI pass/fail and findings in one message; apply feedback via `/tzurot-review-response` — and read every `###` section of a review body, not only its Summary.
- Run `pnpm ops gh:runs-for-sha` (the SHA-pinned run list; its `RUNS_*` sentinels in `pr-monitoring.md` § Outcomes) before reporting green: a run that dies before dispatch creates zero check-runs, so a green `gh pr checks` list alone is not proof CI ran. A green review run with no new `claude[bot]` body means the action completed but posted nothing — `gh run rerun <run-id>`.
- CI failures and new CodeQL alerts surface via `PushNotification`.
- Numbers and enumerations in the PR body and commit bodies are re-derived against the head REF, never the working tree.

## No Standalone Scripts

**All tooling lives in `packages/tooling/`** as TypeScript, never as bash
scripts. New dev tool: `src/dev/<name>.ts` + colocated test + registration
in `src/commands/dev.ts` (+ a root `package.json` shortcut if frequent).
**Exception:** `scripts/` may hold one-off migration/codegen scripts that run
once and are deleted.

## References

`packages/tooling/README.md` (full tooling guide), `docs/reference/tooling/OPS_CLI_REFERENCE.md`, `docs/reference/STATIC_ANALYSIS.md`, `docs/reference/RAILWAY_CLI_REFERENCE.md`, `docs/reference/GITHUB_CLI_REFERENCE.md`, `docs/reference/tooling/pr-monitoring.md` (gate reasoning + fire-time procedure).
