---
name: tzurot-orchestration
description: 'Orchestrator mode: when to delegate implementation to a worker agent, the spec template every worker gets, and the full-diff review gate before any commit; and the cloud dispatch mode (one cloud unit beside one local unit). Invoke with /tzurot-orchestration at the start of any implementation unit run in orchestrator mode — the moment a task fix shape is known, before the first src Edit/Write.'
lastUpdated: '2026-12-23'
---

# Orchestrator Mode

**Invoke with /tzurot-orchestration** at the start of any implementation unit
run in orchestrator mode — the moment a task's fix shape is known, BEFORE the
first src Edit/Write.

## Why this procedure exists

Separating the drafting context from the judging context is what catches
confident-but-wrong work: the context that wrote a diff cannot see its own
assumptions, and a fresh reader can. The orchestrator's full-diff read is the
gate that stops worker defects before CI does.

## Mode decision table

Who drives the main loop determines the delegation posture. The mechanism is
quality — fresh context plus an independent diff review — not budget.

**Fable-driven NESTED DISPATCH is the PRIMARY workflow for routine work**
(owner verdict): Fable drives the main loop and dispatches one Opus
orchestrator + Sonnet worker per unit. **The Opus single-hop main loop is the
documented BACKUP lane** for when Fable usage runs low — a fallback, not a
deprecation. Release operations are **not** model-scoped: release safety rests
on the per-release owner-approval gate (`00-critical.md` § Merge Approval),
which is model-independent. Schema and migration work, and any owner-taste
call, still escalate to the owner regardless of driver. The rows describe the
own-lane (Agent-tool) mechanics: when § Dispatch lane's meter names a
cross-lane worker, that lane's how-line replaces the Agent call, and the rest
of this skill's gates still apply.

| Driver                                                | Posture                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Fable main loop** _(PRIMARY — routine work)_        | **Nested dispatch is the STANDARD** — mechanics and contract in § Nested dispatch below; Fable's own full-diff read stays the gate. Inline only for: trivial mechanical edits (~≤5 lines), work where writing the spec genuinely costs more than the edit, or the harness-protected-file main-loop fallback (§ Dispatch lane). Review-round fixes are NOT an inline carve-out — batch each round's findings into one dispatch, preferring a SendMessage resume of the unit's own orchestrator (/tzurot-review-response § 3a).                                                                                                                                                                                                                                                                                                                                         |
| **Opus main loop** _(BACKUP — low Fable usage)_       | **Nested dispatch for SUBSTANTIVE units under this driver too** (owner call): one fresh Opus orchestrator + Sonnet worker per unit, same § Nested dispatch contract, with the Opus main loop's own full-diff read as the gate (fresh context, not model tier, catches defects — a same-model instance re-verifies premises the authoring context can't see past, at marginal cost to the non-binding budget). Mechanical-class units may go single-hop Sonnet (§ Worker model tier). But do NOT delegate work finishable in a handful of tool calls: Opus 5 over-delegates by documented tendency (prompting guide § controlling subagent spawning). Review-round fix batches are dispatch work under this driver too (/tzurot-review-response § 3a) — the handful-of-tool-calls exception never covers them: inline round-fixes are how self-fed review loops start. |
| **Cloud unit** _(at most one, beside one local unit)_ | A unit's orchestrator + worker and gates run in a cloud VM and deliver a pushed branch; the driver's full-diff read stays the gate. Launch, step 0, and what stays local: § Cloud dispatch below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Bulk reading/exploration**                          | Explore/Plan agents, either driver. Reading fan-out is delegation's cheapest and least risky use. **Any read fan-out of ~4+ files, or any search across unknown locations, goes to `Explore` with `model: "haiku"` passed on the Agent call — never inline** (mechanism below the table).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

**Why Explore gets `model: "haiku"` per-call**: an unpinned Explore inherits
the main-loop model (inference from the tool schema, not a live probe) and
bills the scarcest budget, while every file read inline re-bills as
main-loop input on all later turns.

**Worker model tier (settled)**: for a **mechanical-class** unit — one whose
spec describes the edit precisely (renames, sweeps, fixture updates, applying
a settled pattern across files) — the orchestrator passes `model: sonnet` on
the Agent call instead of the default Opus model (same `seyag:implementer`
contract, only the model overridden per-call); an edit that can be described
precisely does not need Opus-tier judgment to execute, and the spec template
produces exactly that. Sonnet is the STANDING tier for mechanical-class units.
(The per-call override is verified only on an Anthropic lane; on other lanes
the lane's own model serves regardless of the passed field — TASK-1318.)
Semantic-class units (design judgment inside the
diff) stay on Opus. If a Sonnet unit ships a semantic defect: append it to
TASK-487's notes (that file is the tier's standing evidence ledger; its Done
status does not bar appends, and appends are file edits only — the CLI's
`--notes` flag REPLACES the whole section and has destroyed notes before)
AND drop mechanical-class delegation back to Opus for subsequent units.
Resume Sonnet only when the recorded analysis attributes the defect to
spec/scope rather than the worker tier, or the owner calls it.

## Dispatch lane — consult the meter before any dispatch

`lane-meters --for implement` is a machine-local fleet command (installed on
the operator's machine) that reads live lane meters and prints the unit
class's routing. The routing is a how-line — the lane's launch command; an
empty or unparseable output, a non-zero exit, or a missing command counts
as absent → treat the lane as the driver's own. Every implementation
dispatch begins with it, then:

- **Cross-lane** goes to the how-line's headless worker:
  - a separate worker process;
  - the spec is inlined with its `## Premise ledger` heading — the prompt
    itself must carry the heading (the lane's premise lint parses for it, per
    the worker's contract; not probed here);
  - worktree per that worker's contract;
  - the spec carries the template **Fallback worker contract** unless the
    lane contract is verified to cover those clauses, and inlines the
    verification-floor commands (the template's **Verification gates** item)
    unless it is verified to cover the floor.
- **Own-lane** keeps the Agent-tool workers this skill describes — same-lane
  dispatch prefers a visible subagent.
- **Fallbacks to the Agent-tool path**: the how-line's launch is refused (it
  fails or the lane is explicitly unavailable) or the worker gave up after
  its relaunch (the machine-local stall signal — for example agy-worker
  exit 5 after two stalls in fresh conversations; not exercised live on
  this route). The lane order is machine-local posture, never hardcoded
  here.

One class routes independently of the meter: harness-protected files
(`.claude/hooks`, `.claude/skills`, `.claude/rules`, `.github`). Headless
workers cannot edit them (probed; the block is worker-process-specific — a
visible Agent-tool subagent's Edit reaches `.claude/skills/`,
`.claude/hooks/`, and `.claude/rules/` unblocked; `.github/` assumed, not
probed), so a unit spanning src and protected files splits by class: the src
part takes the meter's lane, the protected part goes to a visible
Agent-tool subagent, and the main loop is the fallback only when no subagent
path fits — the Agent tool is unavailable in this harness, or the subagent's
Edit came back denied — with the dispatching turn stating which one applied;
that fallback is the standing exemption to the ≤5-line inline limit; the
general spec-cost inline exception (`10-working-posture.md` § Delegation
posture) also applies to protected files — when it fires instead, the lane
line records the deviation from the dispatch default (still capped at five
lines; only the no-subagent fallback above lifts the cap). The dispatch
names its lane and one-line reason — including which fallback or exception
applied — in the dispatching turn's text, with the durable line in the PR
body's verification section, and the full-diff read (§ When the worker
reports) stays the gate on every lane.

## Nested dispatch — the Fable-driver standard

On the meter's own lane (§ Dispatch lane): one Agent call
(`subagent_type: "general-purpose"`, `model: "opus"`,
`isolation: "worktree"`) whose prompt IS a full orchestration spec — every
section of the spec template below, plus the nested-specific contract points
here. The Opus orchestrator grounds itself in the worktree, spawns ONE Sonnet
worker (`subagent_type: "seyag:implementer"`, `model: "sonnet"`, NO
isolation flag — it must edit the orchestrator's own worktree; absolute
paths, `pwd` confirmed) for the mechanical edits, runs every verification
gate, and reports with verbatim gate tails.

How this composes with § Worker model tier: that section's single-hop
`model: sonnet` dispatch is the OPUS-DRIVER rule and is unchanged. Under
nested dispatch the Opus layer is NOT skipped for mechanical-class units — the
layer is the quality mechanism (independent grounding, gates, and an honest
report), not a tier choice — and the inner worker stays Sonnet regardless of
unit class: semantic judgment inside the diff belongs to the ORCHESTRATOR
layer, which resolves it itself rather than promoting the worker.

The dispatch prompt's non-negotiable contract points:

- **Step 0 is base-SHA verification with the self-heal authorized** (§ "The
  base IS stale by default"). Name the SHA with its subject line. **Copy the
  four-condition self-heal block from that section VERBATIM — never
  paraphrase it**. A LOCAL-only
  commit is a valid base — the worktree shares the object store, so committing
  a precursor (e.g. a schema/migration half) on the feature branch in the main
  tree and dispatching against that SHA works without any push.
- **The inner worker's first action is `pwd` PLUS an assertion that the path
  contains `.claude/worktrees/`** — not a bare "confirm pwd".
- **The inner worker never sources git state from loaded context** — branch,
  modified files, base SHA come only from a command it just ran; the harness
  injects a session-start snapshot that is stale by hours, and workers have
  reported it as current.
- **Instruct the inner worker to end its turn with its report as its final
  text and make NO `SendMessage` attempt** — the orchestrator receives the
  Agent tool result directly.
- **Work the harness cannot do in a worktree stays with the main loop**:
  anything needing `.env` or the local dev DB (migrations, `db:*` commands)
  is done in the MAIN tree and committed as the base the worker self-heals
  onto.
- **NO commits, branches, or pushes** — the deliverable is a dirty worktree
  plus the report. This supersedes the spec template's **Branch setup** item
  for nested dispatch: the harness's own `worktree-agent-*` branch already
  satisfies branch setup, and step 0's base verification takes its place as
  the separate first step.
- **Expect a bare worktree**: no node_modules, no built dist. The prompt says
  to run `pnpm install` + `pnpm --filter "./packages/**" build` up front, and
  that "Failed to resolve entry for package @tzurot/…" means unbuilt dist,
  not a bad diff. Per-package `.bin` links arrive incomplete — the root-hoisted
  `node_modules/.bin/vitest` from the package dir is the fallback when
  `pnpm --filter <pkg> test` cannot resolve.
- **The dispatching turn states the expected wall time** from the measured
  range for the unit class — initial units ~20–45 min, review-round fixes
  ~5–20 min — so the owner has a "not stuck yet" horizon.
- **Verification gates enumerated as exact commands** with the instruction to
  capture verbatim tails, run sequentially, and never run repo-wide heavy
  commands. The canary set opens with the purpose canary (§ The spec
  template, **Verification gates**). Canaries (Core Principle 9) are
  DERIVED from the claim set, not chosen by taste: for every behavior the
  PR body will assert as fixed or pinned, the spec names the mutation that
  falsifies it. A claim with no
  canary is the signal the claim is unverified — give it one or scope the
  sentence down. A canary pins the case it runs, not the general property: a
  body claim broader than its canary gets a second canary varying the next
  property, or a sentence scoped to the fixture actually run. Named canaries
  get run and reported. A canary fixture places the mutation's damage
  strictly INSIDE the fixture, never on the boundary being tested — a cut
  that lands ON the boundary passes with the fix deleted, so the fixture
  reports coverage while verifying nothing. The spec states the cut
  position, and the report shows the red tail.

When the orchestrator reports, the main loop's side: **read the FULL diff in
the worktree** (your own read — § When the worker reports), confirm the main
tree's feature branch is still at the SHA the dispatch named as base, then
transfer: `pnpm ops worktree:transfer <path> --base <sha>` runs `add -A`
(a plain `git diff` never includes untracked files — without it a
worker-created file transfers silently incomplete) → patch → apply in the
main tree → byte-identical compare → no-unpushed-commits check → worktree
removal, refusing on the first failure. Both checks are the loss window:
the byte-identical diff covers everything uncommitted, the no-unpushed
check covers anything a worker committed against its contract — either
alone leaves work deletable, so that removal's `--force` is sanctioned
ONLY here. The touched packages' test suites and `pnpm quality` then run
in the main tree (sequentially); the gates, commit, PR and monitor stay
yours, and the review gate is not delegated and not skipped for a
clean-looking report.

After a transfer, rebuild EVERY edited package's dist before the gates (a
stale `config-resolver` dist reddened the conformance tier). A
nested-dispatch worktree needs `cache-invalidation` built, and
`clients`/`embeddings` before `tooling`. Batch a drain by DEFECT CLASS, not
by area. `worktree:transfer` refuses
`no-unpushed-base` when `release:finalize` rewrote develop under a running
worktree: confirm the content landed with `git diff --stat <old-base>
<new-twin>` (only finalize-carried files differ), then transfer by hand:
`git -C <wt> add -A && git -C <wt> diff --cached > patch`, `git apply`,
`cmp` the applied `git diff --cached` against the patch, and
`git cherry origin/develop <wt-branch>` (no `+` lines) before
`git worktree unlock`, `remove --force` and `branch -D`.

## Cloud dispatch — one cloud unit beside one local unit

A unit's orchestrator + worker and all its gates run in a Claude Code cloud
session (a VM that clones GitHub). Evidence and billing: doc-108. **When**: at
most ONE cloud unit in flight, beside at most one local gate-running unit
(`05-tooling.md` § Resource Constraints still governs the
local side). Stays local: Railway operations and data probes (the VM has no
Railway CLI or token),
anything needing a real secret value from `.env`, and applying migrations to
dev or prod. Everything else is eligible: the component tier, `pnpm quality`,
migration AUTHORING against the VM's own Postgres, and the integration tier —
the Deck runs out of memory on it; the VM is the only place outside CI that can.

**Launch (driver): `cloud-launch`.** Deck Platform's launcher assembles the
whole prompt and records every attempt — do not hand-roll `claude --cloud`:

```bash
cloud-launch --repo <repo> --name <unit-name> --title "<title>" \
  --spec <spec file> --branch <type/description> --base <pushed base ref> \
  --class implementation --model opus --permission-mode auto
# --permission-mode auto passes through cloud-launch; honoured by
# --cloud unverified until TASK-1109
# --model opus is an explicit pin (opus is the default): a future
# launcher-default change cannot silently alter the launch tier
# not yet exercised end-to-end - TASK-1556 acceptance pending
```

Its prompt carries, in order: the launch-class line, the placement guard and
base check (it checks out BRANCH at REF's sha; REF must already be on origin —
exit 3 otherwise), the usage gate (`claude-usage --ok` then the repo's
`cloud-gate`, fail closed, applied for either `--class` value — `implementation` here,
`test-only` for suite runs), seyag `rules/core.md`
§ Safety verbatim, `.claude/cloud/step0.md` as step 0, the spec as `## Task`,
and the Delivery contract (push the branch, open no PR, write the report to
`/tmp/report.md` in Bash calls of at most 350 characters, ~3-line final
message). It strips the session's `ANTHROPIC_*` model mapping from the launch
child, so the VM always reaches Anthropic as the account even from a
z.ai-routed driver; `--model` defaults to opus and never to the driver's own
model (a non-Anthropic id is refused). `bypassPermissions` is refused.
Success is parsed, never assumed: exit 0 + "Created cloud session" + exactly
one `claude --teleport session_…` line; anything else is UNKNOWN — read the
attempt's `launch.log` and the claude.ai sessions list before launching
again; nothing retries on its own. Attempts are recorded under the launcher's
state dir: `cloud-launch --list` (add `--ids` for session ids). The Agent
tool's `isolation: "remote"` is NOT a cloud path: it silently runs in a local
worktree. Routines (RemoteTrigger) work and bill the plan like cloud sessions
now do; they are the fallback only.

**Step 0 lives in `.claude/cloud/step0.md`** — the launcher injects it
automatically; don't restate it in a spec. It delegates VM provisioning to
`CLOUD_SETUP_VM=1 bash .claude/cloud/setup.sh` (Node 24, pnpm, Redis, the
Postgres cluster, the `.env` fixture) and carries the env-sourcing,
report-obligation, cloud-results stop-protocol and cloud-guard rules.
The database (the `tzurot` role, the `tzurot_integration_test` database, the
vector/citext extensions), the `.env`, the installs and the migrations
(`pnpm ops db:deploy`) all come from step 0 (`setup.sh`); every
implementation spec's `## Task` section adds three things:

1. the unit's own command or suite invocation, every Bash call that runs a
   repo tool prefixed `. /tmp/cloud-env.sh && ` from the checkout root
   (step0.md item 1 — Bash keeps no exports between calls);
2. the report path: keep `cloud-results/**` OFF the feature branch
   entirely — finish the work, push the feature branch, then
   `git switch -c scratch/report-<unit-name>-r<N>`, commit the report to
   `cloud-results/<unit-name>/report.md` on the temp branch,
   `git push origin scratch/report-<unit-name>-r<N>:refs/heads/cloud-results/<unit-name>/r<N>`
   (round N — ref creation, no fast-forward requirement, ever),
   `git switch -`, then `git branch -D scratch/report-<unit-name>-r<N>`
   (safe: its commit is on the remote ref). The `scratch/` prefix is
   `.husky/pre-push`'s sanctioned skip class for WIP/throwaway pushes
   (the hook's "Scratch branch detected - skipping all checks" branch) —
   a report-only temp branch pushing a non-consumed ref is that class,
   and the ref's own CI run (ci.yml triggers on `branches: ['**']`)
   still covers the tree, so the skip costs no coverage. The feature
   branch is never rewritten locally or
   remotely, and no command in the spec is on `00-critical.md`
   § Destructive Commands' ask-first list. The SAME report content goes
   to `/tmp/report.md` (the Delivery contract) and the committed copy —
   the driver reads the sibling ref
   (`git fetch origin cloud-results/<unit-name>/r<N>` then
   `git show FETCH_HEAD:cloud-results/<unit-name>/report.md`);
   `/tmp/report.md` itself is never committed (gap confirmed upstream by
   Deck Platform at `bin/cloud-launch:253-254`, fix filed with them; this
   spec-side path sweeps when their fix lands). The driver picks a unique
   unit name per launch — the ref key depends on it;
3. the `setup_rc=1` override: on a setup stop, push a stop report to the
   round's sibling ref — same `scratch/report-<unit-name>-r<N>` temp
   branch, same `refs/heads/cloud-results/<unit-name>/r<N>` push — with
   `SETUP STOP` as the report's first line, the `setup_rc=` value and the
   stop reason beneath. The feature branch is not pushed on this path
   (nothing passed setup). The push needs no node/pnpm either way: before
   the installs step husky is not yet installed (`git push` runs
   hookless); after it, the `scratch/` skip fires. This replaces the
   earlier "report the stop reason in the final message and push
   nothing": no harness carries `get_run_log`, so the final message is
   unreadable to the driver, and a missing ref was indistinguishable
   from a round that never ran (step0.md item 3's results-dir protocol
   is written for `cloud-test/*` suite branches), until TASK-1637 lands.

**Record the id at once:** append the `session_…` id to `docs/local/dispatch/cloud-sessions.md` the moment the launcher prints it; the ledger is the driver-side record across a `/clear` (machine-local — session links are secrets; `cloud-launch --list --ids` re-reads the launcher's own recorded ids). The driver runs `cloud-launch` itself (owner-authorized); don't hand the owner a `!` line for it.

**Contract points that differ from § Nested dispatch.** The base must be
PUSHED — the launcher enforces it (REF must be contained in an origin ref, or
it refuses with exit 3), because the VM clones GitHub: a local-only commit is
not a valid base. The
deliverable is a pushed branch and no PR (no `gh` in the VM); the driver opens
it with the canonical PR-create command from `/tzurot-git-workflow` § Create
PR, plus `--head <branch>` (the repo's default branch is `main`, so `--base
develop` stays explicit). The driver opens the PR from the feature branch
as-is — no report is ever on it, so no drop step and no history rewrite
exists. The driver reads the round-N report from
`cloud-results/<unit-name>/r<N>` (`git fetch origin
cloud-results/<unit-name>/r<N>` then
`git show FETCH_HEAD:cloud-results/<unit-name>/report.md` — a bare
`git show` reads the checkout's HEAD, not the fetched report); the
movement signal for
review round N is that exact ref existing (`git ls-remote origin
refs/heads/cloud-results/<unit-name>/r<N>` — non-empty means the round
ran). The initial launch writes `r1`; the spec's `## Task` section
names the unit's round number N explicitly, and each review-round
resume of the unit bumps N — the driver supplies it, so a resumed
session never guesses. The CI cost is real: each report push starts a CI run (ci.yml
triggers on every branch push) and re-runs the VM pre-push gate; what the
design guarantees is that the PR branch's own tip never moves on a
report-only round, so the PR's CI checks and review state are untouched
and nothing re-reviews the PR. After the PR merges, closes, or is
abandoned, the driver deletes the unit's sibling refs in ONE command
(`git ls-remote origin 'refs/heads/cloud-results/<unit-name>/*'`, then
`git push origin --delete refs/heads/cloud-results/<unit-name>/r1 refs/heads/cloud-results/<unit-name>/r2 …` — the delete push runs the local pre-push hook once; from a synced
develop checkout it exits at the empty-changed-files step before any
gate (executed against origin in PR #2879 round 6 with a throwaway ref,
so run the cleanup from a synced develop; TASK-1638 piece 3 would also
classify `cloud-results/*` deletes as scratch)) — leftover sibling refs
surface as dangling branches in the session-start sweep, so the deletion
is part of the unit's lifecycle. The main tree
is not on the pushed branch, so the
driver arms the standard CI monitor with the SHA substitution pointed at the
fetched remote branch instead of `HEAD`: `git fetch origin <branch>`, then
`--sha $(git rev-parse origin/<branch>)`. The
cloud orchestrator is its session's own main loop; Seyag's `dispatch-posture-gate`
reaches it only if the VM loads the seyag plugin (unverified), so the spec
itself tells it to hand all src edits above five lines to ONE Sonnet
worker, and always carries the spec template's **Fallback worker contract**
clauses — plugin load on the VM is unverified, so the worker may be
`general-purpose` with no contract of its own. Observed behavior: units
have ignored that and split their edits into five-line pieces instead,
which is correct but slow. The VM never loads harness `core.md`; the
launcher injects that file's § Safety section verbatim into every prompt
(`CLOUD_LAUNCH_CORE`, default the seyag plugin's `rules/core.md` on the
driver's machine) — don't paste it into the spec.

**Reading the result.** Read the pushed branch: `git fetch`, then `git diff
origin/<pushed base branch>...origin/<branch>` — the deliverable is the
branch. RemoteTrigger `get_run_log` would page
the live session log, but no harness installed here carries that tool
(`cloud-launch -h` documents the probe); the report-shape contract
(`/tmp/report.md`, printed in ≤350-character Bash calls, ~3-line final
message) still holds. The ≤350-character prints are the launcher's own
Delivery requirement, and their stated reader is the attempt log (`launch.log` — the
log-reader claim rests on `cloud-launch -h` wording and is unverified
until the first real launch, on TASK-1556's acceptance sweep list; it
sits under the launcher's state dir, the UNKNOWN-outcome diagnostic),
which cuts entries at ~400 characters. The copy the
driver reads is the unit's report on the sibling ref —
`cloud-results/<unit-name>/report.md` on ref `r<N>`; the two copies
(`/tmp/report.md`, committed) carry the same content. The driver's
full-diff read stays the review gate, as in § When the
worker reports. Relay the session link to the owner in chat only, never in a
commit, PR body, or doc (`00-critical.md` § Claude Session URLs Are Secrets).
**Review rounds**: prefer resuming the unit's own cloud session with
`SendMessage` (its name is in `ListAgents`), per `/tzurot-review-response`
§ 3a — a finished session re-allocates its sandbox with the existing clone
and cached setup, acts on the message, and cannot message back. No harness
here carries `get_run_log`, so there is no live run log to watch: the
round's report push to `cloud-results/<unit-name>/r<N>` IS the movement
signal — instruct resumed sessions to always push it, even for a no-op
round or a setup stop, with the report saying which, so round N's ref
not existing reliably
means the round never ran (by construction of ref creation; the full sequence — temp branch,
commit, ref push, `FETCH_HEAD:` read, batched delete — executed
end-to-end against origin in PR #2879 round 6 with a throwaway unit
name, though not yet from a VM unit). A cloud session in
a different permission mode may hold the message for owner approval in its
own UI, and nothing reports that back: if round N's ref does not exist,
fall back to a fresh cloud unit on the pushed branch — it gets its OWN
unit name (a fresh ref namespace, so a stalled predecessor's refs cannot
collide with it). A ref that DOES exist whose report leads with
`SETUP STOP` is a failed round: read the stop reason from the report and
diagnose before any relaunch — never relaunch the same spec into the
same broken setup.

## The spec template

Every implementation spec carries these sections, by name. A missing section is
a gap the worker will fill by guessing.

Read `.claude/rules/01-architecture.md` and `.claude/rules/02-code-standards.md` before writing a spec for code: they load only when a matching file is opened, and a spec grounded through agents never opens one.

1. **Task** — the design decisions already made. The worker executes; it never
   designs. Include a ledger under the exact heading `## Premise ledger`:
   every premise the spec asserts about RUNTIME behavior carries a one-line
   cite of the read that established it, and the orchestrator is instructed to
   re-verify each by probe or test — not by re-reading the same code — before
   building on it. Two rows are mandatory in every
   ledger, because both failures are invisible from inside the spec: the grep
   for the FIX'S OWN NAME (is it already built?) and the grep for a PRIOR TASK
   ID or shipped PR that already covers it. `dispatch-spec-ledger-gate.sh`
   blocks a worktree dispatch carrying no such section — looking in the named
   spec file when the prompt names one, and in the PROMPT ITSELF when the
   instructions are inline, because writing a spec into the Agent call instead
   of a file does not make its premises any more checkable by the worker. It
   enforces the section's PRESENCE only; its quality is the orchestrator's
   re-verification, which no hook can see. The same gate also blocks two
   mechanical spec defects a worker discovers only by hitting them: a
   `pnpm --filter @tzurot/<pkg> <script>` the package does not declare, and a
   base SHA that resolves but is not the main checkout's HEAD.

   A unit that adds, renames or removes an export adds a third ledger row (advisory;
   the gate above checks only the section):
   `git grep -nE "vi\.(doM|m)ock\(.*<path tail>" -- ':!*.md'`, the tail being
   the module's last path segments (`utils/logger`, not one test's relative
   specifier) (it is a regex: escape any `.` in the tail), plus
   `git grep -nE "vi\.(doM|m)ock\(['\"]@tzurot/<pkg>['\"]" -- ':!*.md'`
   when a package's root entry re-exports the module. Neither sees a mock of
   some other file that re-exports it (rare: `02-code-standards.md` bans
   re-export files). Triage each hit by where its export list lives:

   - an explicit factory, or the object it returns (a same-file
     `vi.hoisted`/local const or a shared `test/mocks/*` object), or the
     `__mocks__/<file>` sibling behind a factory-less `vi.mock(path)`: a
     sanctioned fixture edit in that file, because a missing key leaves the
     new export `undefined` (on a rename, rename the key; never add one
     beside it; on a removal, delete the stale key);
   - a factory spreading `importOriginal()` or `vi.importActual()`: nothing
     on an add; on a rename or removal, rename or delete any override key
     for the old name, since a stale override leaves the new name running
     the real implementation;
   - a factory-less `vi.mock(path)` with no `__mocks__` sibling: automocked,
     so the export exists as a stub (vitest's documented automock, not probed
     here); check its return value only if callers depend on it.

2. **Files in scope** — mandatory, never omitted. Every `file:line` cite is
   marked "verify before editing — cites drift". State how the enumeration was
   derived (the exact grep) and its positive control (the known-present
   instance it matched), so the orchestrator can re-run and extend it. Name
   what the pattern cannot see: an identifier grep misses a STRUCTURAL copy of
   a type, so pair it with a distinctive field-name sweep.
3. **Budget headroom** — for every named file, its current ESLint-counted line
   total and headroom to 400 (`npx eslint <file> --rule '{"max-lines":["error",{"max":1,"skipBlankLines":true,"skipComments":true}]}'`
   — `wc -l` is not the metric, `02-code-standards.md`). Where headroom is
   smaller than the expected addition, name the extraction target as a
   PRE-AUTHORIZED routine decision rather than a stop; same for any touched
   function already at `max-lines-per-function`/`max-statements`/`max-params`.

   The same accounting covers EVERY enforced ceiling the change approaches,
   not just ESLint's: the always-loaded line and byte budgets
   (`pnpm ops lines:check`), dashboard settings-per-page, Discord's field,
   description, and customId caps, and any cap the spec itself declares.
   Name each ceiling the unit comes near with its current value and its
   headroom, or pre-authorize the extraction or split that absorbs the
   overrun. A ceiling the spec never named is one the worker discovers as a
   failing gate.

4. **Landmines** — enumerated known traps: formatters that rewrite the file,
   gated baselines, hook behavior, fixture shapes. Say up front that the worker
   edits files with the Edit tool and never an interpreter heredoc rewrite
   script — `python-heredoc-edit-guard.sh` blocks those, and each block costs
   the worker a retry.
5. **Authorized routine decisions** — name the 2–3 calls the worker may make
   solo. Everything material not listed is a stop condition.
6. **Stop conditions** — the task-specific ones, on top of the agent contract's
   defaults.

   **Fallback worker contract** — when the worker is `general-purpose` (the
   fallback where the seyag plugin is not loaded) or carries no implementer
   contract of its own (a cross-lane headless worker whose lane contract is
   unverified to cover these clauses), the spec carries the implementer role
   clauses itself. The clauses bind the leaf/edit worker; a nested-dispatch
   orchestrator that itself runs `general-purpose` does not inherit the
   no-sub-spawning clause — it forwards this contract to its inner worker
   when that worker is `general-purpose`:

   - execute the spec exactly and STOP and report instead of improvising
     when readings diverge materially (a conflict between the spec and an
     enforced test/guard, or a file that doesn't match the spec's
     description);
   - no commit/push/branch beyond the spec's named step;
   - no sub-spawning, including never verifying its own work with a
     subagent;
   - never weaken a gate, lint rule, or guard to satisfy the spec;
   - regenerate generated artifacts only through their sanctioned commands —
     when `packages/clients/src/routes/**` is in scope, the spec inlines the
     sequence: build `@tzurot/clients`, run `pnpm ops codegen:routes`,
     report the generated route count beside the count of routes the spec
     adds (details: `05-tooling.md` § After a branch switch, and stale
     dist);
   - scratch stays contained in one temp directory, named in the report,
     never loose in `/tmp` or the repo — a path the spec itself names (e.g.
     the report file, a step-0 block's Redis dump dir) is not worker
     scratch;
   - the full report contract — verbatim gate tails, every deviation
     flagged, every routine call listed, the final git state — plus
     everything in **Report requirements**, whose list is the complete one.

7. **Verification gates — enumerate the exact commands, copied from the target
   package's `package.json` scripts** (or the direct `npx` equivalent when the
   script is absent — and say which): a missing script produces empty `pnpm`
   output indistinguishable from a silent pass. Name every gate CI will run
   for the touched packages; in particular BOTH `typecheck` AND
   `typecheck:spec` where the package defines it (separate tsconfig — plain
   `typecheck` misses test-file errors). Sequential, long timeouts, never in
   parallel (`05-tooling.md` § Resource Constraints). The worker verification
   floor (`02-code-standards.md` § Testing Standards) applies even where this
   list omits a gate. A spec bound for a cross-lane headless worker inlines
   the floor's commands explicitly unless its lane contract is verified to
   cover the floor: such a worker may not load `.claude/rules/` and cannot
   see the floor as a default.
   **Default the gate list to the touched packages' WHOLE-package commands**
   (`pnpm --filter <pkg> test`) plus every repo-level gate CI runs for them.

   Two repo-level gates no per-package command can see, so name them explicitly: `pnpm depcruise` (circular imports, boundaries) for any unit that creates a module or adds an import edge between existing modules, and `pnpm cpd && pnpm ops cpd:check` (duplication ratchet) for any unit that adds a route file, a PUT/DELETE pair, or two sibling handlers with a shared preamble. Both run only inside `pnpm quality`, which a worktree can't run whole. Extracting a new leaf module or a module-private helper (no re-export file) to break a cycle or a clone is a pre-authorized routine decision. A third for units touching bot-client rendering or the Discord surface: `pnpm ops surface:inventory --check` (~9s, measured) — the pre-push hook mirrors it unconditionally on code pushes, so a worktree unit that stales the snapshot fails at push; refresh with `pnpm ops surface:inventory --write` and fold the snapshot pair into the unit's commit.

   A fourth for every unit, the format check, with `<base>` the base SHA named in step 0: `(git diff -z --name-only --diff-filter=d <base>; git ls-files -z --others --exclude-standard) | xargs -0 -r npx prettier --check --ignore-unknown`. It leaves the index alone; `--diff-filter=d` skips deleted paths, `--ignore-unknown` skips files prettier has no parser for (`.sh`, `.sql`, `.prisma`; an explicit path without one is an error), and `-z` keeps paths with spaces whole. eslint does not enforce formatting and CI's `pnpm format:check` covers every file, while lint-staged rewrites only ts/md/json/yaml, after the diff review, so the committed diff differs from the reviewed one and a `.js`/`.cjs` file reaches CI unformatted.

   A file-scoped test list is systematically narrower than CI. Name individual files only IN ADDITION, as a canary.
   **The canary set opens with the unit's PURPOSE** — one sentence under its own `## Purpose` heading, placed as the first entry of this item, saying what the unit exists to make true — and the canary that falsifies THAT sentence is named and run FIRST. Read its failure COUNT, not just that it is non-zero: a claim-derived canary reddens its own test by construction, but a purpose canary reddens however much of the suite genuinely depends on the purpose, so a count low against the code paths the purpose spans is a coverage gap to close before proceeding. A spec with no purpose canary is a spec defect; the orchestrator says so rather than proceeding. Canaries here follow the same rule as the nested-dispatch contract, whichever driver dispatches: derived from the claims the PR body will make, one falsifying mutation per claim, each scoped to the case it runs, and cut strictly inside the fixture rather than on the boundary under test (§ Nested dispatch).

   **A unit that adds a mode, flag or entry point to an existing pipeline carries the mode-contract table** (`02-code-standards.md` § A New Mode Into an Existing Pipeline Needs a Mode Contract) in this item, its rows filled from the grounding read, each naming its pinning test or `GAP`; the real-chain test's mutation joins the canary set.

8. **Branch setup** — as a separate first step. The develop-code-commit-guard
   evaluates the current branch before compound commands run, so branch
   creation has to land on its own before any edit. For worktree spawns this
   step is preceded by the base-SHA verification WITH self-heal authorization
   (§ Worktree spawns › "The base IS stale by default") — never a bare
   verify-and-stop.
9. **Report requirements** — deviations flagged, verbatim verification tails,
   survivor-grep results, and the purpose canary's failure COUNT with a
   verdict on whether it matches the code paths the purpose spans. Git-state claims (current branch, base SHA,
   porcelain status) appear as pasted command output, never restated prose.
   The same holds for every claim of having verified, confirmed, or measured
   something — in the spec, the report, and the PR body alike: the sentence
   names the command whose output is the evidence, or it is not a
   verification claim. The report lists claim/canary pairs so the main loop
   can see an unpaired claim before the PR body is written. It also carries
   **one line per Premise ledger row**: verified (with the command whose output
   is the evidence), falsified (with what is true instead), or not reachable
   from this worktree — a ledger nobody answers row by row enforces nothing.
   The report also **declares the delegation shape**
   ("no inner worker — I judged the unit small enough" is a valid answer;
   silence is not) and carries **transfer notes**: tiers the worktree could
   not reach (`typecheck:spec`, `pnpm test:component` when a snapshot surface
   changed), gitignored artifacts the transfer must not sweep in, and whether
   the main tree's branch moved during the dispatch window.

## Worktree spawns

**Any worker that MUTATES files runs with `isolation: "worktree"` on the Agent
call — no exceptions but one: the INNER worker of a nested-dispatch pair runs
with no isolation flag, because its job is to edit the outer orchestrator's
already-isolated worktree, not a third tree (§ Nested dispatch).** A same-tree file-mutating worker and an orchestrator
that keeps using `git checkout` are fighting over one working tree: the
orchestrator's branch hop silently carries the worker's uncommitted edits onto
another branch. Same-tree spawns are for read-only analysis only — plus the sanctioned
nested-dispatch inner worker above, which is not a violation. Should the rule
nonetheless be violated and an UNsanctioned file-mutating worker found sharing
the tree,
the damage-control posture is: the orchestrator FREEZES its own git operations
(checkout, pull, rebase, merge) until the worker reports.

**Passing the flag is not proof it took effect — verify the tree immediately
after dispatch**, before the orchestrator does anything else with git:

```bash
git worktree list        # a NEW tree must be listed for the worker
```

(This checkpoint is for workers dispatched WITH the isolation flag — the
sanctioned nested-dispatch inner worker is expected to appear in no list of
its own, and its absence is not a freeze trigger.)

Only the main tree listed means the worker is in the SHARED tree despite
`isolation: "worktree"`. Why the flag can be ignored is **unknown and unprobed** — do not
record a cause. The response is the damage-control freeze above: no checkout,
pull, rebase, or merge until the worker reports. The weaker universal guard is
worth having too — re-read `git branch --show-current` immediately before any
commit, since a background agent can move it under you.

Before trusting any code-grounded output from a worktree-isolated worker,
verify the worktree's base against the intended SHA:

```bash
git -C <worktree-path> log -1 --format='%H %s'
```

A stale base is the failure mode that reads as competence: the worker behaves
correctly against the code it can see, and confidently "corrects" a spec that
was right about the code it cannot.

### The base IS stale by default — dispatch with a self-heal, not a stop

**The harness cuts agent worktrees from `main`, not from the orchestrator's
branch** (a worker dispatched from `develop` starts on the last release, missing everything merged since). The
`worktree-agent-*` branch shape is likewise observed harness behavior, not
repo-defined — if the harness ever changes it, the gate fails closed (the
worker stops instead of self-healing). With `worktree.baseRef: "head"` set in
tracked settings, agent worktrees branch from the current checkout's HEAD
instead, so the required base is usually already in place — but that HEAD is
read at SPAWN TIME, so the main checkout must be parked on the dispatch's
target branch before the Agent call, and a branch hop between units re-creates
the stale-base case the self-heal below still covers; the self-heal
below stays as the fail-closed backstop for a session whose settings are
overridden or stale. Treat the stale
base as the expected state and put the correction IN the dispatch prompt, as
the worker's step 0:

- Name the required base SHA **with its subject line**, so the worker's
  `git log -1` check is self-evidently right or wrong.
- **Authorize the self-heal**: if HEAD differs from the required SHA AND
  `git status -s` is empty AND the current branch is the agent's own
  `worktree-agent-*` branch AND `git log <required-sha>..HEAD --oneline` is
  empty (no commits would become unreachable — a clean tree says nothing
  about COMMITTED work, and this must hold even when the check is re-run out
  of order), the worker runs `git reset --hard <required-sha>` and
  re-verifies. The object store is shared with the main checkout, so no fetch
  is needed and the SHA is always reachable when it exists locally. This is
  the one sanctioned standing exception to `00-critical.md`'s ASK-FIRST
  `git reset --hard` entry, scoped to the agent's own throwaway
  worktree-agent branch under exactly these conditions.
- STOP remains the instruction when any condition fails: the tree is dirty,
  the branch is not a worktree-agent branch, commits exist past the required
  SHA, or the SHA is unreachable.

**A bare verify-and-STOP wastes the entire dispatch.** The harness AUTO-REMOVES
a worktree whose worker stops having changed nothing — so the correctly-stopped
worker cannot be resumed into it (its cwd is gone, and a resume then lands in
the shared tree, the exact state the isolation mandate exists to prevent).
Mid-run `SendMessage` steering loses the race too: the base check completes
before the message delivers. The self-heal authorization in the prompt is the
only correction that arrives in time.

### Resuming a worktree-isolated worker

**Check `git worktree list` BEFORE the `SendMessage`, not only after.** A
worker whose own report says it made no edits has no worktree left to resume
into — the harness already removed it (§ "The base IS stale by default") —
so the resume would land in the shared checkout. That signal is free: the
worker's report says whether it edited. A missing tree means re-dispatch
fresh. This narrows the resume preference in § When the worker reports; it
does not reverse it.

**A `SendMessage` resume can silently drop the isolation** — the resumed run
can make every edit in the ORCHESTRATOR's tree while the tool result says only
"resumed from transcript", so this fails silently in the direction the worktree
mandate exists to prevent. A resume runs in the
BACKGROUND — `SendMessage` returns while the worker's turn is still executing —
so there is no checkpoint to gate on: the check below races the worker rather
than preceding it. Run it as soon as the resume returns, and until it comes
back clean, treat the resumed worker as same-tree and its diff as suspect,
which means the freeze posture above applies to the orchestrator's own git
operations:

```bash
git worktree list                 # the worker's worktree should still be listed
git branch --show-current         # the orchestrator tree must NOT be on the worker's branch
```

### Cleaning up stale agent worktrees

The harness leaves `.claude/worktrees/agent-*` trees and their `.git/worktrees/*/locked` files behind after the session exits; expect it after every heavy dispatch session.

1. The lock's pid is the Claude Code session process itself, the same pid for every worktree of that session. So "pid dead" gates removal only AFTER the session ends. In-session, the only safe gate is this skill's transfer pair: the applied diff byte-identical AND `git log --oneline --not --remotes` empty.
2. Per tree: `git -C <wt> status --short` (dirty is normal: transferred diffs) and the unpushed-commit check, run WITHOUT `2>/dev/null` (suppressed stderr once reported 0 over real pre-rebase commits).
3. Verify dirty files as shipped: hash-match against `origin/develop`, else blob-in-history (`git log --all --reflog --find-object=<hash>`), else spot-diff (residue is pre-prettier or pre-squash).
4. `git worktree unlock <wt> && git worktree remove --force <wt>`, then `git worktree prune`.
5. Orphan `worktree-agent-*` branches outnumber trees. `git branch -d` refusing means nothing, because rebase-merge rewrites SHAs. The gate is `git cherry origin/develop <b>`: zero `+` lines is safe. Check each `+` commit by subject (`git log origin/develop --grep=<subject>`); it's usually a pre-rebase or pre-final-round copy of merged work. Then `-D`.

## While the worker runs

Pre-stage the next unit's grounding; never touch the worker's files while it
holds them (`10-working-posture.md` § Momentum — monitors exist so waiting is
never the activity).

**Board and tracker commits go to `develop` — check the branch first.** If the
main tree is parked on a feature branch while a dispatch runs,
`git switch develop`, commit, and switch back: a board commit made on a feature branch pushes as a silent "Everything up-to-date" no-op. Interaction with `05-tooling.md` § PR Monitoring: a branch hop moves
`$(git rev-parse HEAD)`, so arm any pending CI monitor — and see its SHA echo
— before hopping, not after. Backstopped by `board-commit-branch-gate.sh`.

**A nested orchestrator waits on its inner worker through the Agent tool
result, never a `run_in_background` poll loop** — and any background waiter
it does start for an external condition carries its own bound and prints its
exit reason, so the harness panel never shows an unbounded Running row behind
an agent that already reported.

## When the worker reports

If this session has not loaded 01 and 02 yet, Read them before the diff: `git diff` does not load a path-scoped rule.

**Read the FULL diff before any commit — the orchestrator's OWN read, never
delegated to a verifier subagent.** This gate is the reason the split works;
skipping it collapses orchestration back into a single context that reviewed
nothing, and delegating it re-collapses it from the other side (the judging
context must be the one that carries the spec's intent). Opus 5 in particular
delegates readily by documented tendency — Anthropic's own guidance: do not
use subagents to verify or double-check your own work. Then:

- A flagged stop or ambiguity is a good outcome, not a worker failure to work
  around. Resolve it and **resume the SAME worker** (`SendMessage` to its
  agent id) rather than spawning fresh — the resume retains the worker's full
  working context and rides the prompt cache, where a fresh spawn re-pays the
  entire spec and re-grounding. Spawn fresh only when the worker's own
  grounding is suspect (stale worktree base, confused state) — or when the
  worker's agent id did not survive a compaction boundary: ids cannot be
  enumerated afterward (same gap as Monitor ids, `CLAUDE.md` § Compaction
  Instructions), so a lost id means fresh-spawn is the only path. **A resume is
  not isolation-preserving** — re-verify per § Resuming a worktree-isolated
  worker before the resumed worker edits anything.
- Check every reported deviation against the spec's intent, not just its
  letter.
- **Verify, don't relay.** Re-run `git -C <worktree> log -1`,
  `status --porcelain`, and `diff --stat` for every git claim the report makes,
  and `git diff --stat -- <file>` for every "I added tests to X". A worker's "this canary cannot redden"
  is also a claim: build the discriminating fixture before accepting it.
- Re-run the gates yourself when the worker's verification tails are absent or
  truncated; a claim without command output is unverified.
- **Then sweep OUTWARD from the diff.** The leak shape is a claim or instruction on a surface the diff did not touch — a system-prompt constant still naming a field the new mode removed, an adjacent instruction string describing the old shape.
  Enumerate, by name, the prose and constants that DESCRIBE the behavior the
  unit changed but live outside its diff, and read each one. Neither the
  worker (out of its diff) nor the reviewer above (reading only the diff) is
  positioned to catch this — the orchestrator is.
- Then the normal commit → PR → monitor cycle per `/tzurot-git-workflow`.
- **Review-round hard cap (~6 rounds/PR)**: past it, stop iterating in this
  context — hand the open findings to a fresh-context implementer or the owner
  (`/tzurot-review-response` § 5a).

## Opus-main-loop posture

Habits that matter more when Opus 5 drives the main loop than when it
works behind a spec.

- **Compact at unit boundaries, proactively.** Error quality degrades as the
  context window fills, and the degradation is invisible from inside it.
  Close the unit out to `CURRENT.md` / the tracker first, then compact — a
  boundary compaction loses nothing, while a mid-unit one loses the
  work-stack pointer (`10-working-posture.md` § Delegation posture).
- **Calibrate written-deliverable length.** Opus 5's disk deliverables (docs,
  backlog entries, PR bodies, CURRENT.md paragraphs) run longer than prior
  models' by documented tendency. Match length to what the task needs — cover
  the substance, no padded sections, no redundant summaries; the `lines:check`
  budgets are the backstop, not the target.

## Relationship to the rules

- **`seyag:implementer`** is the worker's own contract — the
  spec template above supplies what that contract expects to receive (the
  seyag plugin's implementer; where the plugin is not loaded, a
  `general-purpose` agent takes the same spec — the ledger gate then only
  WARNs on phantom scripts for it; on a single-hop dispatch, pass
  `isolation: "worktree"` to restore the block — a nested inner worker keeps
  no isolation by contract (it edits the outer orchestrator's tree), so its
  orchestrator re-checks the spec's gate list itself).
- **`00-critical.md`** § Merge Approval and § Never Merge PRs Without Completed
  CI govern the merge gate; the diff-read gate here sits before it, not instead
  of it.
- **`10-working-posture.md`** § Momentum and § Scope contract govern what the
  orchestrator does between dispatches.
- **`/tzurot-review-response`** owns what happens when the reviewer, rather
  than the orchestrator, finds the defect.
