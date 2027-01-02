---
paths:
  - 'packages/tooling/**'
  - 'packages/*/stryker.config.mjs'
  - 'packages/*/stryker-logger-ignorer.mjs'
  - '.jscpd.json'
  - 'knip.json'
  - '.dependency-cruiser.cjs'
  - '.claude/**'
  - '.husky/**'
  - '.github/**'
  - 'docs/reference/tooling/**'
  - 'scripts/**'
---

# Tooling Internals

Constraint surface for tooling, CI, and hook work — loads with the paths
above. The repo-wide decision-point triggers (secret rotation, security
advisories, gate/count traps, PR monitoring) stay in `05-tooling.md`.

## Codebase Analysis (Xray)

**Use `pnpm ops xray --summary` for an architectural overview** — full mode
lists every declaration. `--format md` is the LLM-consumable form;
`--suppressions` audits lint suppressions (`02-code-standards.md`).

## Mutation-Score Ratchet (Stryker)

`pnpm --filter @tzurot/<pkg> test:mutation` runs Stryker for one tracked
package; `pnpm ops mutation:check --summary` is the CI gate;
`pnpm ops mutation:update-baseline` is the only sanctioned refresh and needs a
fresh LOCAL report for EVERY tracked package. Tracked set: `MUTATED_PACKAGES`
(`packages/tooling/src/mutation/mutation-check.ts`). On a genuine score drop,
close the test gaps — never hand-edit the baseline. Measurement-basis refreshes
(tool/impl bump, package onboarding) state per-package deltas in the PR.
`ignoreStatic` stays OFF. Services are not per-PR viable (30-70min); don't
re-attempt without new data. Adding a package: 4-step checklist in
`packages/tooling/src/mutation/mutation-check.WHY.md` § Onboarding.

## Test Audits

`pnpm ops test:audit` is the coverage ratchet (CI); `--update` is the only
sanctioned baseline refresh, run only after closing coverage gaps behind a
genuine drop or for a measurement-basis change (tool bump, package onboarding,
or a `TEST_AUDIT_IMPL_VERSION` bump in
`packages/tooling/src/audits/audit-version.ts`), with per-package deltas stated in
the PR. Bump `TEST_AUDIT_IMPL_VERSION` whenever measurement-affecting logic
changes.

## CPD (Duplication Ratchet)

Bump `FILTER_IMPL_VERSION` (`packages/tooling/src/cpd/postFilter.ts`) when
the call-dominance heuristic changes. The metric, the tripped-ratchet options
and the never-raise-the-baseline rule: `02-code-standards.md` § Duplication,
Helpers, and the CPD Ratchet. Triage: `cpd:filtered --show-pairs 25`.

## Guards (Structural enforcement)

All guards hard-fail on findings. `guard:workflow-sync` covers ONLY `claude-code-review.yml` and `claude.yml` — those must land via a **main-cut** branch (a develop-first change silently disables claude-review on every PR until the next release); it self-skips on main-cut branches, `--base main` overrides. Other workflow files (`ci.yml`) may land via develop like any code change.

**After editing any hook, run its probe** — `guard:hook-probes` is the backstop, not the loop. Registry: `packages/tooling/src/dev/check-hook-probes-registry.ts`, bidirectional over `.claude/hooks/*.sh` AND `.husky/`. Probes run concurrently (`DEFAULT_PROBE_CONCURRENCY` in `check-hook-probes.ts`), so every probe must isolate temp state under `mktemp` or scope it by PID. `develop-code-commit-guard.probe.sh` needs local `develop` and `main` branches (`git fetch origin develop:develop` on a fresh clone). A probe for a self-referential guard keeps its trigger pattern in the probe file as fixture data fed on stdin, never in the invoking command line.

While `removed-identifier-sweep.probe.sh` runs, its throwaway worktrees under `/tmp/tmp.*` can hold a branch, and `git switch` fails with "already used by worktree at /tmp/tmp…". Wait for the probe to end and try again. Don't remove the path: it may belong to a live run.

`pnpm ops lines:check` keeps the instruction surfaces (`.claude/rules`
total — path-scoped ones included, `CURRENT.md`, `.claude/skills`
bodies) within their LINE and BYTE budgets, and holds `CLAUDE.md` +
`.claude/rules/*.md` under a hard 147,000-char ceiling (Claude Code's
instruction-file warning total, which no baseline refresh can raise).
The ceiling counts path-scoped files too — it over-states what a fresh
session carries, the conservative direction, on purpose. `--breakdown`
ranks every file worst-first by bytes — the trim order the
`/tzurot-doc-audit` economy pass consumes. `pnpm ops
lines:update-baseline` makes budget growth explicit; `--surface <name>`
scopes the write — the unscoped write ratchets a trimmed surface DOWN
and a grown one UP in the same commit.

## Backlog lint + digest

`pnpm ops backlog` (also `pnpm backlog:lint`) gates structural checks over
`now.md`, cross-references, and tracker task files; `pnpm ops backlog:digest`
is the session-start briefing and never gates. **The check list is
`backlogLint.ts`'s `problems` array, not any prose enumeration** — read the
array. Its warning naming an uncommitted file under `backlog/` is non-gating.

## Audit-tool infrastructure (Layers 1-3)

**Before adding a new audit tool, read [`docs/reference/audit-enforcement.md`](../../docs/reference/audit-enforcement.md)** — skipping its checklist fails CI in non-obvious ways.

## Model calls from tooling

GLM-family calls from tooling, pilots, evals and one-off scripts go through the owner's flat-rate Z.ai coding plan, never metered OpenRouter: the `zai-coding` provider, base URL `AI_ENDPOINTS.ZAI_CODING_BASE_URL` (`@tzurot/common-types/constants/ai`), a bare model id (`glm-5.3`), key `ZAI_CODING_API_KEY`. OpenRouter is only for families the plan doesn't carry (e.g. an Anthropic judge). The production extraction worker already runs on the plan; any summarizer mirrors it. Before any model-calling spec, add a Premise-ledger row for each call family's provider and cost model. The key is NOT in the local `.env`. Pull it into the shell at run time (`railway variables --environment development --service ai-worker --json | jq -r .ZAI_CODING_API_KEY`), and never write it to disk or print it. The plan endpoint honours `thinking: { type: 'disabled' }`; OpenRouter's GLM route rejects every reasoning-off form ("Reasoning is mandatory for this endpoint"). Council's TPM-sealed `~/.claude-mcp-servers/council/credentials/keys.cred` holds council's own, separate Z.ai key in an owner-approved store outside the never-write-to-disk rule above: don't "fix" it, and never overwrite it with Tzurot's dev key.

## The process-residue default

**Low-priority residue from process work is dispositioned in the PR body, not filed.** Process work is a PR whose substance lies under `.claude/`, `.husky/`, `packages/tooling/`, or `.github/`, with bookkeeping under `tracker/`, `backlog/`, `planning/`, `docs/`, or the root markdown files free to ride along; a diff that touches any runtime file (runtime as `10-working-posture.md` § Ship in bounded units defines it, plus `packages/test-utils/` and `packages/test-factories/`) is not process work, and its residue files. Residue is the tail such PRs leave — a fail-open branch, an unprobed guard arm, a "tune it if it proves noisy" watch, the nits at a review-round cap — whose only trigger is the next touch of the same file, so a task for it is pool weight no query surfaces (a **carried** item's trigger is instead the next process-work PR, below). File it only when it earns `medium` or above on the priority axis: `medium` for a cost measured rather than hypothesized, `high` for a prod-correctness or data-rights dimension.

In the PR body: a `## Residue` section, one line per item — what it is, its file in backticks, and exactly one disposition: **fixed** here, **declined** with the technical reason (the ruled-out bar, `06-backlog.md` § Ruling an item out, applies unchanged — merit, not effort; "pre-existing" is never the reason), **filed** as `TASK-N` with the sentence that earns it `medium` or above, or **carried**. A carried item:

- **Sits on a durable surface** — the owner's role-file `Next` line (owner-local, so not verifiable by a reviewer or CI) or a tracker task that already exists for its own reasons — and the residue line names which. Carried never creates its surface: a new tracker task is **filed** at the priority the item earns. The carry is written when it is decided, not promised for later — the role-file line, or a `carried from #<PR>: …` note on the tracker task — so both surfaces record the carry, expose it to a search, and receive removal the same way. The role file is the record local sessions read — they drive this repo's PR creation (cloud units deliver pushed branches, not PRs — `tzurot-orchestration` § Cloud dispatch — one cloud unit beside one local unit); without it, outstanding carries are sourced from earlier PR bodies' `## Residue` sections and from the tracker notes.
- **Rides one pickup.** The first process-work PR opened after the carry takes the carried items it can under its own review and gate (the easy ones first, never delaying a high of its own), disposes what it took as fixed, declined or filed with each line naming the carry it disposes (`carried from #<PR>`), and removes what it took from its surface — the role-file `Next` entry is deleted; on a tracker task, the `carried from #<PR>` note is, while the task itself keeps its own lifecycle. **Carried** is not available to what it took, and what the pickup does not take it **files** at the priority the item earns, `low` included — the `medium` floor of this section does not bind an expired carry: a carry rides exactly one pickup. A concurrent PR sees the take as the item's removal from the surface — the deleted entry or note. A pickup PR closed without merging restores the entries it took — the carry has not ridden, and the closed PR's `## Residue` lines dispose nothing.
- **Is left alone by runtime PRs:** a runtime PR has no Residue section — its residue files — so it either fixes a carried item outright or leaves it carried.
- **Is deferred with a trigger:** in `10-working-posture.md` § Everything not-done gets a disposition's five states, a carried item is deferred, its trigger being the pickup above.

A residue line with no durable surface behind it names no future PR and no trigger. The owner-call boundary in harness `core.md` § Everything not done gets a disposition when you decide fails closed here too — if declining feels wrong, that is the `medium` signal, file it.
